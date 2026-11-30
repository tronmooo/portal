// ── Connections to the MCP server (/api/mcp) ────────────────────────────────
// Pure, no I/O. The server half is server/mcp-connections.ts.
//
// A CONNECTION is one outside app's access to the account:
//   - "oauth": an app the person approved on the Connect to Portol screen.
//     It holds a short-lived access token and a refresh token that rotates.
//   - "key": a personal API key the person made in Settings, for their own
//     scripts and developer tools. It does not expire; it can be revoked.
// Either carries a GRANT (shared/mcp-permissions.ts) and is listed under
// Settings → Connected apps.
//
// A credential names the account it belongs to, so checking one costs one row
// read: `portol_<kind>_<account id, base64url>.<secret>`. Only SHA-256 hashes
// are stored, in ONE preferences row per account (`mcp_connections`), changed
// on the server under a lock; the generic preferences route refuses the key.
// A credential is accepted ONLY in the Authorization header — never in an
// address, a query string or a body field of /api/mcp.
import { sanitizeGrant, type McpGrant } from "./mcp-permissions";

export const MCP_CONNECTIONS_PREF = "mcp_connections";
export const MAX_MCP_CONNECTIONS = 20;
export const MCP_NAME_MAX = 80;

export const MCP_TOKEN_KINDS = ["key", "at", "rt", "code"] as const;
export type McpTokenKind = (typeof MCP_TOKEN_KINDS)[number];

/** Access tokens live an hour; refresh tokens 60 days from their last use; a code two minutes. */
export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60;
export const AUTH_CODE_TTL_S = 120;
/** A refresh token just replaced still works this long, for a client whose answer was lost. */
export const REFRESH_GRACE_S = 60;

export interface StoredConnection {
  id: string;
  kind: "key" | "oauth";
  name: string;
  grant: McpGrant;
  createdAt: string;
  lastUsedAt: string | null;
  /** key: the token's last four characters, to tell keys apart. */
  hint?: string;
  /** key: SHA-256 (hex) of the key. */
  keyHash?: string;
  /** oauth: the client that was approved and where it sends the person back. */
  clientId?: string;
  redirectHost?: string;
  /** oauth: live access tokens (the current one, and the one it replaced until that expires). */
  access?: Array<{ hash: string; expiresAt: string }>;
  refreshHash?: string;
  refreshExpiresAt?: string;
  prevRefreshHash?: string;
  prevRefreshUntil?: string;
  /** oauth: the authorization code this connection was made from (a replayed code revokes it). */
  codeHash?: string;
}

/** An approval waiting for the app to collect its tokens. */
export interface PendingCode {
  hash: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  name: string;
  redirectHost: string;
  grant: McpGrant;
  expiresAt: string;
}

export interface ConnectionsRow { connections: StoredConnection[]; codes: PendingCode[] }

/** What a screen may see of a connection: no hashes. */
export interface PublicConnection {
  id: string;
  kind: "key" | "oauth";
  name: string;
  grant: McpGrant;
  createdAt: string;
  lastUsedAt: string | null;
  hint?: string;
  redirectHost?: string;
}

export function publicConnection(c: StoredConnection): PublicConnection {
  return {
    id: c.id, kind: c.kind, name: c.name, grant: c.grant, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt,
    ...(c.hint ? { hint: c.hint } : {}), ...(c.redirectHost ? { redirectHost: c.redirectHost } : {}),
  };
}

const HEX64 = /^[0-9a-f]{64}$/;
const isHash = (v: unknown): v is string => typeof v === "string" && HEX64.test(v);
const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

/** A name a person or an app gave: one line, bounded. */
export function cleanMcpName(v: unknown): string {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MCP_NAME_MAX);
}

/** The stored row. An unreadable row or an unusable entry is dropped, never guessed. */
export function parseConnectionsRow(raw: unknown): ConnectionsRow {
  const empty: ConnectionsRow = { connections: [], codes: [] };
  if (typeof raw !== "string" || !raw.trim()) return empty;
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return empty; }
  if (!parsed || typeof parsed !== "object") return empty;
  const out: ConnectionsRow = { connections: [], codes: [] };
  const seen = new Set<string>();
  for (const item of Array.isArray(parsed.connections) ? parsed.connections : []) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
    if (item.kind !== "key" && item.kind !== "oauth") continue;
    const base: StoredConnection = {
      id: item.id, kind: item.kind, name: cleanMcpName(item.name) || "Connection",
      grant: sanitizeGrant(item.grant),
      createdAt: isIso(item.createdAt) ? item.createdAt : new Date(0).toISOString(),
      lastUsedAt: isIso(item.lastUsedAt) ? item.lastUsedAt : null,
    };
    if (item.kind === "key") {
      if (!isHash(item.keyHash)) continue;
      base.keyHash = item.keyHash;
      if (typeof item.hint === "string") base.hint = item.hint.slice(0, 8);
    } else {
      if (typeof item.clientId !== "string" || !item.clientId) continue;
      base.clientId = item.clientId;
      if (typeof item.redirectHost === "string") base.redirectHost = item.redirectHost.slice(0, 200);
      base.access = (Array.isArray(item.access) ? item.access : [])
        .filter((a: any) => a && isHash(a.hash) && isIso(a.expiresAt)).slice(-2)
        .map((a: any) => ({ hash: a.hash, expiresAt: a.expiresAt }));
      if (isHash(item.refreshHash) && isIso(item.refreshExpiresAt)) { base.refreshHash = item.refreshHash; base.refreshExpiresAt = item.refreshExpiresAt; }
      if (isHash(item.prevRefreshHash) && isIso(item.prevRefreshUntil)) { base.prevRefreshHash = item.prevRefreshHash; base.prevRefreshUntil = item.prevRefreshUntil; }
      if (isHash(item.codeHash)) base.codeHash = item.codeHash;
    }
    seen.add(base.id);
    out.connections.push(base);
    if (out.connections.length >= MAX_MCP_CONNECTIONS) break;
  }
  for (const c of Array.isArray(parsed.codes) ? parsed.codes : []) {
    if (!c || !isHash(c.hash) || !isIso(c.expiresAt)) continue;
    if (typeof c.clientId !== "string" || typeof c.redirectUri !== "string" || typeof c.challenge !== "string") continue;
    out.codes.push({
      hash: c.hash, clientId: c.clientId, redirectUri: c.redirectUri, challenge: c.challenge,
      name: cleanMcpName(c.name) || "App", redirectHost: String(c.redirectHost ?? "").slice(0, 200),
      grant: sanitizeGrant(c.grant), expiresAt: c.expiresAt,
    });
    if (out.codes.length >= 10) break;
  }
  return out;
}

export function serializeConnectionsRow(row: ConnectionsRow, now: number = Date.now()): string {
  // Expired approvals are dropped whenever the row is written.
  const codes = row.codes.filter((c) => Date.parse(c.expiresAt) > now).slice(-10);
  return JSON.stringify({ v: 1, connections: row.connections.slice(0, MAX_MCP_CONNECTIONS), codes });
}

// ── Credential format ───────────────────────────────────────────────────────

const TOKEN = /^portol_(key|at|rt|code)_([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{32,64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): boolean { return UUID.test(String(v ?? "")); }

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(text: string): string | null {
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch { return null; }
}
export const mcpB64urlEncode = b64urlEncode;
export const mcpB64urlDecode = b64urlDecode;

export function formatMcpToken(kind: McpTokenKind, userId: string, secret: string): string | null {
  if (!userId || userId.length > 128) return null;
  return `portol_${kind}_${b64urlEncode(userId)}.${secret}`;
}

/** The kind and account a credential names, or null when it is not shaped like one. */
export function parseMcpToken(token: unknown): { kind: McpTokenKind; userId: string } | null {
  const m = TOKEN.exec(String(token ?? "").trim());
  if (!m) return null;
  const userId = b64urlDecode(m[2]);
  // The id must round-trip: one account, one spelling of its credential.
  if (!userId || b64urlEncode(userId) !== m[2]) return null;
  return { kind: m[1] as McpTokenKind, userId };
}

/** Anything shaped like a Portol credential, for scrubbing text before it is logged or shown. */
export const MCP_TOKEN_PATTERN = /portol_(?:key|at|rt|code)_[A-Za-z0-9_-]{1,200}\.[A-Za-z0-9_-]{8,64}/g;
export function redactMcpTokens(text: string): string {
  return String(text ?? "").replace(MCP_TOKEN_PATTERN, "portol_[redacted]");
}

// ── OAuth clients (dynamic registration, RFC 7591) ──────────────────────────
// Registration is open (any MCP app registers itself), so a client id proves
// nothing: it simply CARRIES what the app registered — its name and where it
// may send the person back. Nothing is stored. The person is the check: the
// Connect screen shows that destination, and PKCE binds the code to the app
// that started the flow.

export interface OAuthClient { name: string; redirectUris: string[] }
export const OAUTH_CLIENT_PREFIX = "pc_";
export const MAX_REDIRECT_URIS = 6;
const MAX_CLIENT_ID_LENGTH = 1800;

const FORBIDDEN_SCHEMES = /^(javascript|data|vbscript|file|about|blob|ftp|ws|wss|chrome|view-source|intent):/i;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
const KNOWN_APP_SCHEMES: ReadonlySet<string> = new Set(["cursor", "vscode", "vscode-insiders", "vscodium", "windsurf", "zed", "claude", "raycast", "jetbrains"]);

/** A redirect URI an app may register: https anywhere, http on this device, or an app's own scheme. */
export function validRedirectUri(uri: unknown): string | null {
  const text = String(uri ?? "").trim();
  if (!text || text.length > 400 || /[\s<>"'`\\]/.test(text) || text.includes("#")) return null;
  if (FORBIDDEN_SCHEMES.test(text)) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url.hostname ? text : null;
  if (url.protocol === "http:") return LOOPBACK.test(url.hostname) ? text : null;
  // A native app's own scheme. Any scheme at all would let a registration
  // point at whatever the operating system does with it (a browser, a mail
  // program, a diagnostic tool), so only two shapes are accepted: a scheme in
  // reverse-domain form (com.example.app:/callback, RFC 8252 §7.1) or one of
  // the editors and assistants known to connect this way. Any other native
  // app uses http on this device.
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  const reverseDomain = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(scheme);
  if (!reverseDomain && !KNOWN_APP_SCHEMES.has(scheme)) return null;
  // Reverse-domain in shape, but the operating system's own (x-apple.systempreferences…).
  if (/^(x-apple|apple|ms|microsoft|android|google|com\.apple|com\.microsoft|com\.google\.android)[.-]/.test(scheme) || /^x-/.test(scheme)) return null;
  return /^[a-z][a-z0-9+.-]{1,60}:\/{1,2}[A-Za-z0-9._~\-/%?&=:@+]*$/i.test(text) ? text : null;
}

/** Where an approval will be sent, in words a person can check. */
export function describeRedirect(uri: string): { host: string; kind: "web" | "device" | "app" } {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:") return { host: url.hostname.toLowerCase(), kind: "web" };
    if (url.protocol === "http:") return { host: "this device", kind: "device" };
    return { host: `${url.protocol}//`, kind: "app" };
  } catch { return { host: "unknown", kind: "web" }; }
}

export function encodeOAuthClient(client: OAuthClient): string | null {
  const name = cleanMcpName(client.name) || "MCP app";
  const uris = Array.from(new Set(client.redirectUris.map(validRedirectUri).filter((u): u is string => !!u)));
  if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) return null;
  const id = OAUTH_CLIENT_PREFIX + b64urlEncode(JSON.stringify({ n: name, r: uris }));
  return id.length <= MAX_CLIENT_ID_LENGTH ? id : null;
}

export function decodeOAuthClient(clientId: unknown): OAuthClient | null {
  const text = String(clientId ?? "");
  if (!text.startsWith(OAUTH_CLIENT_PREFIX) || text.length > MAX_CLIENT_ID_LENGTH) return null;
  const json = b64urlDecode(text.slice(OAUTH_CLIENT_PREFIX.length));
  if (!json) return null;
  let parsed: any;
  try { parsed = JSON.parse(json); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.r)) return null;
  const uris = parsed.r.map(validRedirectUri).filter((u: string | null): u is string => !!u);
  if (uris.length === 0 || uris.length !== parsed.r.length || uris.length > MAX_REDIRECT_URIS) return null;
  const client = { name: cleanMcpName(parsed.n) || "MCP app", redirectUris: uris };
  // One spelling per client: an id that does not re-encode to itself is refused.
  return encodeOAuthClient(client) === text ? client : null;
}

/**
 * Does a redirect URI the app sent match one it registered? Exact, except a
 * loopback address, where the port may differ (RFC 8252: native apps listen on
 * whatever port is free).
 */
export function redirectUriMatches(registered: string[], sent: unknown): string | null {
  const uri = validRedirectUri(sent);
  if (!uri) return null;
  if (registered.includes(uri)) return uri;
  try {
    const s = new URL(uri);
    if (s.protocol !== "http:" || !LOOPBACK.test(s.hostname)) return null;
    for (const r of registered) {
      const u = new URL(r);
      if (u.protocol === "http:" && LOOPBACK.test(u.hostname) && u.pathname === s.pathname && u.search === s.search) return uri;
    }
  } catch { /* not a URL */ }
  return null;
}
