// ── MCP connections: keys, OAuth tokens, and checking a credential ──────────
// The rules are in shared/mcp-connections.ts. Only SHA-256 hashes are stored;
// a credential exists in the clear once, in the answer that issued it.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { storage, createScopedStorage, isSupabaseStorage, type IStorage } from "./storage";
import { writeJournalContext } from "./write-journal";
import {
  ACCESS_TOKEN_TTL_S, AUTH_CODE_TTL_S, MAX_MCP_CONNECTIONS, MCP_CONNECTIONS_PREF, REFRESH_GRACE_S, REFRESH_TOKEN_TTL_S,
  cleanMcpName, formatMcpToken, isUuid, parseConnectionsRow, parseMcpToken, publicConnection, serializeConnectionsRow,
  type ConnectionsRow, type McpTokenKind, type PublicConnection, type StoredConnection,
} from "@shared/mcp-connections";
import { grantIsEmpty, sanitizeGrant, type McpGrant } from "@shared/mcp-permissions";

export class McpConnectionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
/** An OAuth error for the token endpoint (RFC 6749 §5.2). */
export class OAuthError extends Error {
  constructor(readonly error: "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type" | "temporarily_unavailable", message: string) { super(message); }
}

export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
const newSecret = () => randomBytes(32).toString("base64url");
function mint(kind: McpTokenKind, userId: string): { token: string; hash: string } {
  const token = formatMcpToken(kind, userId, newSecret());
  if (!token) throw new McpConnectionError(400, "Connections need a signed-in account.");
  return { token, hash: hashMcpToken(token) };
}
function sameHash(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
const iso = (ms: number) => new Date(ms).toISOString();

const LOCK = "mcp_connections";
const LOCK_TTL_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

async function withRowLock<T>(store: IStorage, fn: () => Promise<T>, busy: () => Error): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (await store.acquireUserLock(LOCK, LOCK_TTL_MS)) break;
    if (Date.now() > deadline) throw busy();
    await new Promise((r) => setTimeout(r, 100));
  }
  try { return await fn(); } finally {
    try { await store.releaseUserLock(LOCK); } catch { /* it expires on its own */ }
  }
}
const busyConflict = () => new McpConnectionError(409, "Another change to your connected apps is still saving. Try again in a moment.");
const busyOAuth = () => new OAuthError("temporarily_unavailable", "Portol is busy. Try again in a moment.");

/** A failed read throws: it is never "no connections" (Rule 7). */
async function readRow(store: IStorage): Promise<ConnectionsRow> {
  return parseConnectionsRow(await store.getPreferenceStrict(MCP_CONNECTIONS_PREF));
}
async function writeRow(store: IStorage, row: ConnectionsRow): Promise<void> {
  await store.setPreference(MCP_CONNECTIONS_PREF, serializeConnectionsRow(row));
}

// ── The app's own Settings (an app session; `storage` is the request's) ─────

export async function listConnections(): Promise<PublicConnection[]> {
  return (await readRow(storage)).connections.map(publicConnection);
}

function usableGrant(raw: unknown): McpGrant {
  const grant = sanitizeGrant(raw);
  if (grantIsEmpty(grant)) throw new McpConnectionError(400, "Choose at least one kind of data, and at least one profile, for this connection.");
  return grant;
}

/** Make a personal API key. The token in the answer is the only time it exists in the clear. */
export async function createApiKey(
  userId: string, input: { name?: unknown; grant?: unknown },
): Promise<{ connection: PublicConnection; token: string; connections: PublicConnection[] }> {
  const grant = usableGrant(input.grant);
  const name = cleanMcpName(input.name) || "API key";
  const { token, hash } = mint("key", userId);
  return withRowLock(storage, async () => {
    const row = await readRow(storage);
    if (row.connections.length >= MAX_MCP_CONNECTIONS) throw new McpConnectionError(400, `You can have ${MAX_MCP_CONNECTIONS} connected apps and keys. Revoke one you no longer use first.`);
    const conn: StoredConnection = { id: randomUUID(), kind: "key", name, grant, createdAt: iso(Date.now()), lastUsedAt: null, keyHash: hash, hint: token.slice(-4) };
    row.connections.push(conn);
    await writeRow(storage, row);
    return { connection: publicConnection(conn), token, connections: row.connections.map(publicConnection) };
  }, busyConflict);
}

export async function updateConnection(
  userId: string, id: string, patch: { name?: unknown; grant?: unknown },
): Promise<{ connection: PublicConnection; connections: PublicConnection[] }> {
  return withRowLock(storage, async () => {
    const row = await readRow(storage);
    const conn = row.connections.find((c) => c.id === id);
    if (!conn) throw new McpConnectionError(404, "That connection no longer exists.");
    if (patch.grant !== undefined) conn.grant = usableGrant(patch.grant);
    if (patch.name !== undefined) conn.name = cleanMcpName(patch.name) || conn.name;
    await writeRow(storage, row);
    forgetAuthFor(userId);
    return { connection: publicConnection(conn), connections: row.connections.map(publicConnection) };
  }, busyConflict);
}

export async function revokeConnection(userId: string, id: string): Promise<{ revoked: PublicConnection; connections: PublicConnection[] }> {
  return withRowLock(storage, async () => {
    const row = await readRow(storage);
    const conn = row.connections.find((c) => c.id === id);
    if (!conn) throw new McpConnectionError(404, "That connection no longer exists.");
    row.connections = row.connections.filter((c) => c.id !== id);
    await writeRow(storage, row);
    forgetAuthFor(userId);
    return { revoked: publicConnection(conn), connections: row.connections.map(publicConnection) };
  }, busyConflict);
}

/** The person approved an app on the Connect screen: the code the app will exchange. */
export async function createAuthorizationCode(
  userId: string,
  input: { clientId: string; redirectUri: string; challenge: string; name: string; redirectHost: string; grant: unknown },
): Promise<string> {
  const grant = usableGrant(input.grant);
  const { token, hash } = mint("code", userId);
  await withRowLock(storage, async () => {
    const row = await readRow(storage);
    if (row.connections.length >= MAX_MCP_CONNECTIONS) throw new McpConnectionError(400, `You can have ${MAX_MCP_CONNECTIONS} connected apps and keys. Revoke one you no longer use first.`);
    const now = Date.now();
    row.codes = row.codes.filter((c) => Date.parse(c.expiresAt) > now);
    row.codes.push({
      hash, clientId: input.clientId, redirectUri: input.redirectUri, challenge: input.challenge,
      name: cleanMcpName(input.name) || "App", redirectHost: input.redirectHost, grant, expiresAt: iso(now + AUTH_CODE_TTL_S * 1000),
    });
    await writeRow(storage, row);
  }, busyConflict);
  return token;
}

// ── The token endpoint (no session: the credential names the account) ───────

export interface TokenResponse { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string }
export const OAUTH_SCOPE = "portol";

type StoreFor = (userId: string) => IStorage;
function accountOf(token: string, kind: McpTokenKind, requireUuid: boolean): string | null {
  const named = parseMcpToken(token);
  if (!named || named.kind !== kind) return null;
  if (requireUuid && !isUuid(named.userId)) return null;
  return named.userId;
}

function issueTokens(conn: StoredConnection, userId: string, now: number): TokenResponse {
  const access = mint("at", userId), refresh = mint("rt", userId);
  const live = (conn.access || []).filter((a) => Date.parse(a.expiresAt) > now).slice(-1);
  conn.access = [...live, { hash: access.hash, expiresAt: iso(now + ACCESS_TOKEN_TTL_S * 1000) }];
  if (conn.refreshHash) { conn.prevRefreshHash = conn.refreshHash; conn.prevRefreshUntil = iso(now + REFRESH_GRACE_S * 1000); }
  conn.refreshHash = refresh.hash;
  conn.refreshExpiresAt = iso(now + REFRESH_TOKEN_TTL_S * 1000);
  return { access_token: access.token, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh.token, scope: OAUTH_SCOPE };
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export interface ExchangeResult { tokens: TokenResponse; userId: string; connection: PublicConnection }

/** authorization_code → tokens. A code works once; a replayed code revokes what it made. */
export async function exchangeAuthorizationCode(
  input: { code: unknown; verifier: unknown; clientId: unknown; redirectUri: unknown },
  storeFor: StoreFor = createScopedStorage, now: number = Date.now(), requireUuid: boolean = isSupabaseStorage(),
): Promise<ExchangeResult> {
  const code = String(input.code ?? "").trim();
  const verifier = String(input.verifier ?? "");
  const userId = accountOf(code, "code", requireUuid);
  if (!userId) throw new OAuthError("invalid_grant", "The authorization code is not valid.");
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError("invalid_request", "code_verifier is required (PKCE).");
  const hash = hashMcpToken(code);
  const store = storeFor(userId);
  return withRowLock(store, async () => {
    const row = await readRow(store);
    const pending = row.codes.find((c) => sameHash(c.hash, hash));
    if (!pending) {
      // A code presented twice: whatever it made is revoked (it may have been stolen).
      const made = row.connections.find((c) => sameHash(c.codeHash, hash));
      if (made) {
        row.connections = row.connections.filter((c) => c.id !== made.id);
        await writeRow(store, row);
        forgetAuthFor(userId);
      }
      throw new OAuthError("invalid_grant", "The authorization code is not valid or was already used.");
    }
    // Whatever happens next, the code is spent.
    row.codes = row.codes.filter((c) => c !== pending);
    const fail = async (message: string): Promise<never> => { await writeRow(store, row); throw new OAuthError("invalid_grant", message); };
    if (Date.parse(pending.expiresAt) <= now) return fail("The authorization code has expired.");
    if (pending.clientId !== String(input.clientId ?? "")) return fail("The authorization code was issued to another client.");
    if (pending.redirectUri !== String(input.redirectUri ?? "")) return fail("redirect_uri does not match the authorization request.");
    if (pkceChallenge(verifier) !== pending.challenge) return fail("code_verifier does not match the code challenge.");
    if (row.connections.length >= MAX_MCP_CONNECTIONS) return fail("This account has reached its limit of connected apps.");
    const conn: StoredConnection = {
      id: randomUUID(), kind: "oauth", name: pending.name, grant: pending.grant, createdAt: iso(now), lastUsedAt: null,
      clientId: pending.clientId, redirectHost: pending.redirectHost, access: [], codeHash: hash,
    };
    const tokens = issueTokens(conn, userId, now);
    row.connections.push(conn);
    await writeRow(store, row);
    return { tokens, userId, connection: publicConnection(conn) };
  }, busyOAuth);
}

/** refresh_token → a new pair. The old refresh token works REFRESH_GRACE_S longer; after that, its reuse revokes the connection. */
export async function refreshAccessToken(
  input: { refreshToken: unknown; clientId?: unknown },
  storeFor: StoreFor = createScopedStorage, now: number = Date.now(), requireUuid: boolean = isSupabaseStorage(),
): Promise<ExchangeResult> {
  const token = String(input.refreshToken ?? "").trim();
  const userId = accountOf(token, "rt", requireUuid);
  if (!userId) throw new OAuthError("invalid_grant", "The refresh token is not valid.");
  const hash = hashMcpToken(token);
  const store = storeFor(userId);
  return withRowLock(store, async () => {
    const row = await readRow(store);
    const current = row.connections.find((c) => sameHash(c.refreshHash, hash));
    const previous = current ? undefined : row.connections.find((c) => sameHash(c.prevRefreshHash, hash));
    const conn = current || previous;
    if (!conn) throw new OAuthError("invalid_grant", "The refresh token is not valid, or the connection was revoked.");
    if (input.clientId !== undefined && String(input.clientId) !== conn.clientId) throw new OAuthError("invalid_grant", "The refresh token was issued to another client.");
    if (previous && !(previous.prevRefreshUntil && Date.parse(previous.prevRefreshUntil) > now)) {
      // An old refresh token after its grace: two holders exist. Cut both off.
      row.connections = row.connections.filter((c) => c.id !== conn.id);
      await writeRow(store, row);
      forgetAuthFor(userId);
      throw new OAuthError("invalid_grant", "The refresh token was already used. The connection was closed; connect again.");
    }
    if (current && !(current.refreshExpiresAt && Date.parse(current.refreshExpiresAt) > now)) {
      row.connections = row.connections.filter((c) => c.id !== conn.id);
      await writeRow(store, row);
      forgetAuthFor(userId);
      throw new OAuthError("invalid_grant", "The connection has expired. Connect again.");
    }
    if (previous) {
      // Within the grace: the client lost the answer to its last refresh. Keep
      // the token it never received out, and hand it a fresh pair.
      conn.refreshHash = undefined;
    }
    const tokens = issueTokens(conn, userId, now);
    if (previous) { conn.prevRefreshHash = hash; conn.prevRefreshUntil = iso(now + REFRESH_GRACE_S * 1000); }
    await writeRow(store, row);
    return { tokens, userId, connection: publicConnection(conn) };
  }, busyOAuth);
}

/** RFC 7009: revoking either token of a connection closes the connection. Unknown tokens are not an error. */
export async function revokeByToken(
  tokenInput: unknown, storeFor: StoreFor = createScopedStorage, requireUuid: boolean = isSupabaseStorage(),
): Promise<{ userId: string; connection: PublicConnection } | null> {
  const token = String(tokenInput ?? "").trim();
  const named = parseMcpToken(token);
  if (!named || (named.kind !== "at" && named.kind !== "rt")) return null;
  if (requireUuid && !isUuid(named.userId)) return null;
  const hash = hashMcpToken(token);
  const store = storeFor(named.userId);
  return withRowLock(store, async () => {
    const row = await readRow(store);
    const conn = row.connections.find((c) => sameHash(c.refreshHash, hash) || sameHash(c.prevRefreshHash, hash) || (c.access || []).some((a) => sameHash(a.hash, hash)));
    if (!conn) return null;
    row.connections = row.connections.filter((c) => c.id !== conn.id);
    await writeRow(store, row);
    forgetAuthFor(named.userId);
    return { userId: named.userId, connection: publicConnection(conn) };
  }, busyOAuth);
}

// ── Checking a credential on a request to /api/mcp ──────────────────────────

export interface McpAuth {
  userId: string;
  connectionId: string;
  connectionName: string;
  kind: "key" | "oauth";
  grant: McpGrant;
}

/** A checked credential is trusted this long on one server instance, so a
 *  revoked one, or a changed permission, takes effect everywhere within seconds. */
export const MCP_AUTH_TTL_MS = 10_000;
const AUTH_CACHE_MAX = 2000;
const authCache = new Map<string, { auth: McpAuth; expiresAt: number }>();
function forgetAuthFor(userId: string): void {
  for (const [k, v] of authCache) if (v.auth.userId === userId) authCache.delete(k);
}
export function clearMcpAuthCache(): void { authCache.clear(); }
/** A credential this instance checked moments ago, without a database read. */
export function recentlyCheckedMcpToken(token: string, now: number = Date.now()): McpAuth | null {
  const hit = authCache.get(hashMcpToken(token.trim()));
  return hit && hit.expiresAt > now ? hit.auth : null;
}

/** "Last used" on the connection: written at most this often, never on the request's path. */
const LAST_USED_EVERY_MS = 5 * 60_000;

/**
 * The account and grant a credential carries, or null. Only a personal API
 * key or an OAuth access token opens /api/mcp — never a refresh token, a code
 * or an app session. A failed read throws and is the caller's 503, never a
 * silent "no such key".
 */
export async function authenticateMcpToken(
  tokenInput: string, storeFor: StoreFor = createScopedStorage, now: number = Date.now(), requireUuid: boolean = isSupabaseStorage(),
): Promise<McpAuth | null> {
  const token = String(tokenInput ?? "").trim();
  const named = parseMcpToken(token);
  if (!named || (named.kind !== "key" && named.kind !== "at")) return null;
  if (requireUuid && !isUuid(named.userId)) return null;
  const hash = hashMcpToken(token);
  const hit = authCache.get(hash);
  if (hit && hit.expiresAt > now) return hit.auth;
  if (hit) authCache.delete(hash);

  const store = storeFor(named.userId);
  const row = await readRow(store);
  // Compare against every credential (no early exit on the first mismatch).
  let match: StoredConnection | null = null;
  let accessExpiry = Infinity;
  for (const c of row.connections) {
    if (named.kind === "key") { if (c.kind === "key" && sameHash(c.keyHash, hash)) match = c; continue; }
    for (const a of c.access || []) {
      if (c.kind === "oauth" && sameHash(a.hash, hash) && Date.parse(a.expiresAt) > now) { match = c; accessExpiry = Date.parse(a.expiresAt); }
    }
  }
  if (!match) return null;

  const auth: McpAuth = { userId: named.userId, connectionId: match.id, connectionName: match.name, kind: match.kind, grant: match.grant };
  while (authCache.size >= AUTH_CACHE_MAX) {
    const oldest = authCache.keys().next().value;
    if (oldest === undefined) break;
    authCache.delete(oldest);
  }
  authCache.set(hash, { auth, expiresAt: Math.min(now + MCP_AUTH_TTL_MS, accessExpiry) });

  const last = match.lastUsedAt ? Date.parse(match.lastUsedAt) : 0;
  // AWAITED: on a serverless function, work left running after the response
  // is frozen with it — and this write holds the connections lock. Left as
  // `void`, a key's first use could freeze holding the lock, and the next
  // change in Settings waited out the lock's whole lifetime and answered 409
  // (production, 2026-12-01). It runs once per LAST_USED_EVERY_MS per connection.
  if (!Number.isFinite(last) || now - last > LAST_USED_EVERY_MS) await touchLastUsed(store, match.id, now);
  return auth;
}

async function touchLastUsed(store: IStorage, id: string, now: number): Promise<void> {
  try {
    // Outside any write journal: a connection being used is not a change to
    // the person's data and must not move their caches.
    // One try for the lock, no queueing: a request never waits behind another
    // change just to note that it happened (the next request notes it).
    await writeJournalContext.exit(async () => {
      if (!(await store.acquireUserLock(LOCK, LOCK_TTL_MS))) return;
      try {
        const row = await readRow(store);
        const c = row.connections.find((x) => x.id === id);
        if (!c) return;
        c.lastUsedAt = iso(now);
        await writeRow(store, row);
      } finally {
        try { await store.releaseUserLock(LOCK); } catch { /* it expires on its own */ }
      }
    });
  } catch { /* best effort */ }
}

/** The credential a request carries: the Authorization header, and nothing else. */
export function mcpTokenFromHeaders(headers: { authorization?: string | string[] }): string | null {
  const h = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  const t = h.replace(/^Bearer\s+/i, "").trim();
  return t || null;
}
