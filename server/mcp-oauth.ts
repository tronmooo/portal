// ── OAuth 2.1 for the MCP server ("Connect to Portol") ──────────────────────
// What an MCP client needs to connect without a pasted key:
//   discovery   /.well-known/oauth-protected-resource   (RFC 9728)
//               /.well-known/oauth-authorization-server (RFC 8414)
//   register    POST /api/oauth/register                (RFC 7591, open, stateless)
//   authorize   /oauth/authorize — the Connect to Portol SCREEN, served by the
//               app (client/src/pages/oauth-authorize.tsx). It reads
//               GET /api/oauth/authorize-info and, on Allow, POSTs
//               /api/oauth/approve; both take the person's APP session.
//   token       POST /api/oauth/token   (authorization_code + PKCE S256, refresh_token)
//   revoke      POST /api/oauth/revoke  (RFC 7009)
// Public clients only (no client secret); PKCE is required. The tokens are
// server/mcp-connections.ts; nothing here stores anything itself.
import type { Express, Request, Response } from "express";
import { storage, createScopedStorage, isSupabaseStorage, type IStorage } from "./storage";
import {
  McpConnectionError, OAuthError, OAUTH_SCOPE, createAuthorizationCode, exchangeAuthorizationCode,
  refreshAccessToken, revokeByToken,
} from "./mcp-connections";
import { recordMcpActivity } from "./mcp-activity";
import {
  MAX_MCP_CONNECTIONS, MAX_REDIRECT_URIS, cleanMcpName, decodeOAuthClient, describeRedirect, encodeOAuthClient,
  redactMcpTokens, redirectUriMatches, validRedirectUri,
} from "@shared/mcp-connections";

type RateLimit = (key: string, maxRequests?: number, windowMs?: number) => boolean;

const ALLOWED_HOST = /^(portol\.me|[a-z0-9-]+\.vercel\.app|localhost(:\d+)?|127\.0\.0\.1(:\d+)?)$/i;

/** The origin this request was made to, for the URLs in OAuth metadata. A host we do not serve reads as production. */
export function publicBaseUrl(req: Request): string {
  const host = String(req.get("host") || "").toLowerCase();
  if (!ALLOWED_HOST.test(host)) return "https://portol.me";
  const local = /^(localhost|127\.0\.0\.1)/.test(host);
  return `${local ? req.protocol || "http" : "https"}://${host}`;
}
export const mcpResourceUrl = (req: Request) => `${publicBaseUrl(req)}/api/mcp`;
/** RFC 9728 §3.1: the metadata for a resource at /api/mcp lives at this path. */
export const protectedResourceMetadataUrl = (req: Request) => `${publicBaseUrl(req)}/.well-known/oauth-protected-resource/api/mcp`;

function openCors(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Protocol-Version");
  res.setHeader("Access-Control-Max-Age", "86400");
}
const noStore = (res: Response) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("Pragma", "no-cache"); };

/** The account's own storage on a request that has no session (the token endpoint). */
const storeForAccount = (userId: string): IStorage => (isSupabaseStorage() ? createScopedStorage(userId) : storage);

export function protectedResourceMetadata(req: Request) {
  const base = publicBaseUrl(req);
  return {
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: [OAUTH_SCOPE],
    resource_name: "Portol",
    resource_documentation: `${base}/integrations`,
  };
}

export function authorizationServerMetadata(req: Request) {
  const base = publicBaseUrl(req);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    revocation_endpoint: `${base}/api/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [OAUTH_SCOPE],
    service_documentation: `${base}/integrations`,
  };
}

export interface AuthorizeParams {
  client_id?: unknown; redirect_uri?: unknown; response_type?: unknown; code_challenge?: unknown;
  code_challenge_method?: unknown; state?: unknown; scope?: unknown; resource?: unknown;
}

export type AuthorizeCheck =
  | { ok: true; clientId: string; clientName: string; redirectUri: string; challenge: string; state: string | null }
  /** `redirect`: the app can be told (the redirect URI itself was valid). */
  | { ok: false; error: string; description: string; redirect: string | null };

function withParams(uri: string, params: Record<string, string | null>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  return url.toString();
}

/** Is this authorization request one the Connect screen may show? Never trusts an unregistered redirect. */
export function checkAuthorizeRequest(q: AuthorizeParams, resourceUrl: string): AuthorizeCheck {
  const client = decodeOAuthClient(q.client_id);
  if (!client) return { ok: false, error: "invalid_client", description: "This app is not registered with Portol. Start the connection again from the app.", redirect: null };
  const redirectUri = redirectUriMatches(client.redirectUris, q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined));
  if (!redirectUri) return { ok: false, error: "invalid_request", description: "The address this app asked to return to is not one it registered.", redirect: null };
  const state = typeof q.state === "string" && q.state.length <= 2000 ? q.state : null;
  const back = (error: string, description: string): AuthorizeCheck =>
    ({ ok: false, error, description, redirect: withParams(redirectUri, { error, error_description: description, state }) });
  if (String(q.response_type ?? "") !== "code") return back("unsupported_response_type", "Only the authorization code flow is supported.");
  const challenge = String(q.code_challenge ?? "");
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return back("invalid_request", "A PKCE code_challenge is required.");
  if (String(q.code_challenge_method ?? "") !== "S256") return back("invalid_request", "code_challenge_method must be S256.");
  if (q.resource !== undefined && q.resource !== null && String(q.resource) !== "") {
    const asked = String(q.resource).replace(/\/+$/, "");
    if (asked !== resourceUrl && asked !== resourceUrl.replace(/\/api\/mcp$/, "")) return back("invalid_target", "This app asked for a resource Portol does not serve.");
  }
  return { ok: true, clientId: String(q.client_id), clientName: client.name, redirectUri, challenge, state };
}

function oauthFailure(res: Response, e: unknown): Response {
  noStore(res);
  if (e instanceof OAuthError) {
    return res.status(e.error === "invalid_client" ? 401 : e.error === "temporarily_unavailable" ? 503 : 400)
      .json({ error: e.error, error_description: e.message });
  }
  console.error("[oauth] token endpoint failed:", redactMcpTokens(String((e as any)?.message || e)));
  return res.status(503).json({ error: "temporarily_unavailable", error_description: "Portol could not complete the request. Try again." });
}

export function registerOAuthRoutes(app: Express, rateLimit: RateLimit): void {
  // ── Discovery ──────────────────────────────────────────────────────────────
  const metadata = (build: (req: Request) => object) => (req: Request, res: Response) => {
    openCors(res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(build(req));
  };
  app.get(/^\/\.well-known\/oauth-protected-resource(\/.*)?$/, metadata(protectedResourceMetadata));
  app.get(/^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/.*)?$/, metadata(authorizationServerMetadata));
  app.options(/^\/\.well-known\/(oauth-protected-resource|oauth-authorization-server|openid-configuration)(\/.*)?$/, (_req, res) => { openCors(res); res.status(204).end(); });
  app.options(/^\/api\/oauth\/(register|token|revoke)$/, (_req, res) => { openCors(res); res.status(204).end(); });

  // ── Dynamic client registration (open; nothing is stored) ─────────────────
  app.post("/api/oauth/register", (req, res) => {
    openCors(res); noStore(res);
    if (rateLimit(`oauth-register:${req.ip}`, 30)) return res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many registrations. Wait a minute." });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) return res.status(400).json({ error: "invalid_redirect_uri", error_description: `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} addresses.` });
    const valid = uris.map(validRedirectUri);
    if (valid.some((u: string | null) => !u)) return res.status(400).json({ error: "invalid_redirect_uri", error_description: "Each redirect URI must be https, http on localhost, or an app's own scheme." });
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== "none") return res.status(400).json({ error: "invalid_client_metadata", error_description: "Portol registers public clients only: token_endpoint_auth_method must be \"none\" (PKCE is required instead of a secret)." });
    const name = cleanMcpName(body.client_name) || "MCP app";
    const clientId = encodeOAuthClient({ name, redirectUris: valid as string[] });
    if (!clientId) return res.status(400).json({ error: "invalid_client_metadata", error_description: "The registration is too large." });
    const client = decodeOAuthClient(clientId)!;
    return res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: OAUTH_SCOPE,
    });
  });

  // ── The Connect screen's two calls (the person's app session) ─────────────
  app.get("/api/oauth/authorize-info", (req, res) => {
    noStore(res);
    const check = checkAuthorizeRequest(req.query as AuthorizeParams, mcpResourceUrl(req));
    if (!check.ok) return res.status(400).json({ error: check.description, code: check.error, redirect: check.redirect });
    const where = describeRedirect(check.redirectUri);
    return res.json({
      client: { name: check.clientName, returnsTo: where.host, returnsToKind: where.kind },
      deny: withParams(check.redirectUri, { error: "access_denied", error_description: "The person did not allow the connection.", state: check.state }),
      max: MAX_MCP_CONNECTIONS,
    });
  });

  app.post("/api/oauth/approve", async (req, res) => {
    noStore(res);
    const userId = String((req as any).userId || "");
    if (!userId) return res.status(401).json({ error: "Sign in to Portol to connect an app." });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const check = checkAuthorizeRequest(body as AuthorizeParams, mcpResourceUrl(req));
    if (!check.ok) return res.status(400).json({ error: check.description, code: check.error, redirect: check.redirect });
    try {
      const code = await createAuthorizationCode(userId, {
        clientId: check.clientId, redirectUri: check.redirectUri, challenge: check.challenge,
        name: check.clientName, redirectHost: describeRedirect(check.redirectUri).host, grant: body.grant,
      });
      return res.json({ redirect: withParams(check.redirectUri, { code, state: check.state, iss: publicBaseUrl(req) }) });
    } catch (e: any) {
      if (e instanceof McpConnectionError) return res.status(e.status).json({ error: e.message, code: "invalid_request" });
      console.error("[oauth] approve failed:", redactMcpTokens(String(e?.message || e)));
      return res.status(500).json({ error: "Portol couldn't complete the connection. Try again.", code: "server_error" });
    }
  });

  // ── Tokens (no session: the code or refresh token names the account) ──────
  app.post("/api/oauth/token", async (req, res) => {
    openCors(res); noStore(res);
    if (rateLimit(`oauth-token:${req.ip}`, 120)) { res.setHeader("Retry-After", "30"); return res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many token requests. Wait a moment." }); }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    try {
      const grantType = String(body.grant_type ?? "");
      // RFC 6749 §5.2: a missing parameter is invalid_request; unsupported_grant_type is for one named but not offered.
      if (!grantType) throw new OAuthError("invalid_request", "grant_type is required.");
      if (grantType === "authorization_code") {
        const out = await exchangeAuthorizationCode(
          { code: body.code, verifier: body.code_verifier, clientId: body.client_id, redirectUri: body.redirect_uri },
          storeForAccount, Date.now(), isSupabaseStorage(),
        );
        await recordMcpActivity(storeForAccount(out.userId), {
          kind: "connection", status: "ok", connectionId: out.connection.id, connectionName: out.connection.name,
          tool: "connected", recordName: `${out.connection.name} was connected`,
        });
        return res.json(out.tokens);
      }
      if (grantType === "refresh_token") {
        const out = await refreshAccessToken({ refreshToken: body.refresh_token, clientId: body.client_id }, storeForAccount, Date.now(), isSupabaseStorage());
        return res.json(out.tokens);
      }
      throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
    } catch (e) { return oauthFailure(res, e); }
  });

  app.post("/api/oauth/revoke", async (req, res) => {
    openCors(res); noStore(res);
    if (rateLimit(`oauth-revoke:${req.ip}`, 60)) return res.status(429).json({ error: "temporarily_unavailable" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    // RFC 7009 §2.1: `token` is required — a request without one is malformed (an UNKNOWN token is still 200, below).
    if (!String(body.token ?? "").trim()) return res.status(400).json({ error: "invalid_request", error_description: "token is required." });
    try {
      const out = await revokeByToken(body.token, storeForAccount, isSupabaseStorage());
      if (out) {
        await recordMcpActivity(storeForAccount(out.userId), {
          kind: "connection", status: "ok", connectionId: out.connection.id, connectionName: out.connection.name,
          tool: "revoked", recordName: `${out.connection.name} disconnected itself`,
        });
      }
    } catch (e: any) {
      console.error("[oauth] revoke failed:", redactMcpTokens(String(e?.message || e)));
      return res.status(503).json({ error: "temporarily_unavailable" });
    }
    // RFC 7009: an unknown token is not an error.
    return res.status(200).json({});
  });
}
