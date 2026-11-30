// ── MCP connection keys: mint, list, revoke, check ──────────────────────────
// The rules are in shared/mcp-keys.ts. Only a key's SHA-256 is stored; the
// token itself is returned once, by createMcpKey, and never again.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { storage, createScopedStorage, isSupabaseStorage, type IStorage } from "./storage";
import { writeJournalContext } from "./write-journal";
import {
  MCP_KEYS_PREF, MAX_MCP_KEYS, cleanMcpKeyName, formatMcpToken, isMcpAccess, parseMcpKeys,
  isUuid, parseMcpToken, publicMcpKey, serializeMcpKeys,
  type McpAccess, type PublicMcpKey, type StoredMcpKey,
} from "@shared/mcp-keys";

export class McpKeyError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

const LOCK = "mcp_keys";
const LOCK_TTL_MS = 10_000;
const LOCK_WAIT_MS = 4_000;

async function withKeysLock<T>(store: IStorage, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (await store.acquireUserLock(LOCK, LOCK_TTL_MS)) break;
    if (Date.now() > deadline) throw new McpKeyError(409, "Another change to your connection keys is still saving. Try again in a moment.");
    await new Promise((r) => setTimeout(r, 120));
  }
  try { return await fn(); } finally {
    try { await (store as any).releaseUserLock?.(LOCK); } catch { /* it expires on its own */ }
  }
}

async function readKeys(store: IStorage): Promise<StoredMcpKey[]> {
  // A failed read throws: it is never "no keys" (Rule 7).
  return parseMcpKeys(await store.getPreference(MCP_KEYS_PREF));
}

export async function listMcpKeys(): Promise<PublicMcpKey[]> {
  return (await readKeys(storage)).map(publicMcpKey);
}

/** Make a key. The token in the answer is the only time it exists in the clear. */
export async function createMcpKey(
  userId: string, input: { name?: unknown; access?: unknown },
): Promise<{ key: PublicMcpKey; token: string; keys: PublicMcpKey[] }> {
  const access = input.access;
  if (!isMcpAccess(access)) throw new McpKeyError(400, "Choose what this connection may do: read, write or full.");
  const name = cleanMcpKeyName(input.name) || "Connection";
  const token = formatMcpToken(userId, randomBytes(32).toString("base64url"));
  if (!token) throw new McpKeyError(400, "Connection keys need a signed-in account.");
  return withKeysLock(storage, async () => {
    const keys = await readKeys(storage);
    if (keys.length >= MAX_MCP_KEYS) throw new McpKeyError(400, `You can have ${MAX_MCP_KEYS} connection keys. Revoke one you no longer use first.`);
    const row: StoredMcpKey = {
      id: randomUUID(), name, access, hash: hashMcpToken(token), hint: token.slice(-4),
      createdAt: new Date().toISOString(), lastUsedAt: null,
    };
    const next = [...keys, row];
    await storage.setPreference(MCP_KEYS_PREF, serializeMcpKeys(next));
    return { key: publicMcpKey(row), token, keys: next.map(publicMcpKey) };
  });
}

export async function revokeMcpKey(userId: string, id: string): Promise<PublicMcpKey[]> {
  return withKeysLock(storage, async () => {
    const keys = await readKeys(storage);
    const next = keys.filter((k) => k.id !== id);
    if (next.length === keys.length) throw new McpKeyError(404, "That connection key no longer exists.");
    await storage.setPreference(MCP_KEYS_PREF, serializeMcpKeys(next));
    forgetAuthFor(userId);
    return next.map(publicMcpKey);
  });
}

// ── Checking a key on a request ─────────────────────────────────────────────

export interface McpAuth { userId: string; keyId: string; access: McpAccess }

/** A checked key is trusted for this long on one server instance, so a
 *  revoked key stops working everywhere within a minute. */
const AUTH_TTL_MS = 60_000;
const AUTH_CACHE_MAX = 2000;
const authCache = new Map<string, { auth: McpAuth; expiresAt: number }>();
function forgetAuthFor(userId: string): void {
  for (const [k, v] of authCache) if (v.auth.userId === userId) authCache.delete(k);
}
export function clearMcpAuthCache(): void { authCache.clear(); }
/** A key this instance checked within the last minute, without a database read. */
export function recentlyCheckedMcpToken(token: string, now: number = Date.now()): McpAuth | null {
  const hit = authCache.get(hashMcpToken(token.trim()));
  return hit && hit.expiresAt > now ? hit.auth : null;
}

/** "Last used" is a convenience: written at most this often, never on the request's path. */
const LAST_USED_EVERY_MS = 60 * 60_000;

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * The account and access a token grants, or null. `storeFor` is the account's
 * own storage (injected by tests); a failed read throws and is the caller's
 * 503, never a silent "no such key".
 */
export async function authenticateMcpToken(
  token: string,
  storeFor: (userId: string) => IStorage = createScopedStorage,
  now: number = Date.now(),
  /** A real database keys accounts by UUID: any other id is not an account. */
  requireUuid: boolean = isSupabaseStorage(),
): Promise<McpAuth | null> {
  const named = parseMcpToken(token);
  if (!named) return null;
  if (requireUuid && !isUuid(named.userId)) return null;
  const hash = hashMcpToken(token.trim());
  const hit = authCache.get(hash);
  if (hit && hit.expiresAt > now) return hit.auth;
  if (hit) authCache.delete(hash);

  const store = storeFor(named.userId);
  const keys = await readKeys(store);
  // Compare against every key (no early exit on the first mismatch).
  let match: StoredMcpKey | null = null;
  for (const k of keys) if (sameHash(k.hash, hash)) match = k;
  if (!match) return null;

  const auth: McpAuth = { userId: named.userId, keyId: match.id, access: match.access };
  while (authCache.size >= AUTH_CACHE_MAX) {
    const oldest = authCache.keys().next().value;
    if (oldest === undefined) break;
    authCache.delete(oldest);
  }
  authCache.set(hash, { auth, expiresAt: now + AUTH_TTL_MS });

  const last = match.lastUsedAt ? Date.parse(match.lastUsedAt) : 0;
  if (!Number.isFinite(last) || now - last > LAST_USED_EVERY_MS) void touchLastUsed(store, match.id, now);
  return auth;
}

async function touchLastUsed(store: IStorage, keyId: string, now: number): Promise<void> {
  try {
    // Outside any write journal: a key being used is not a change to the
    // person's data and must not move their caches.
    await writeJournalContext.exit(() => withKeysLock(store, async () => {
      const keys = await readKeys(store);
      const k = keys.find((x) => x.id === keyId);
      if (!k) return;
      k.lastUsedAt = new Date(now).toISOString();
      await store.setPreference(MCP_KEYS_PREF, serializeMcpKeys(keys));
    }));
  } catch { /* best effort */ }
}

/** The token a request carries: `Authorization: Bearer …`, or the last path
 *  segment of `/mcp/<token>` for an app that cannot send a header. */
export function mcpTokenFromRequest(headers: { authorization?: string | string[] }, path: string): string | null {
  const h = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) {
    const t = h.replace(/^Bearer\s+/i, "").trim();
    if (t) return t;
  }
  const m = /^\/mcp\/([^/?#]+)\/?$/.exec(path);
  if (m) { try { return decodeURIComponent(m[1]); } catch { return null; } }
  return null;
}

export const mcpKeysNeedDatabase = (): boolean => isSupabaseStorage();
