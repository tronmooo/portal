// ── Connection keys for the MCP door (/api/mcp) ─────────────────────────────
// Pure, no I/O. The server half (minting, hashing, checking) is
// server/mcp-keys.ts; the protocol is server/mcp-server.ts.
//
// An outside AI app (Claude, ChatGPT, Cursor, a local model's client…) reaches
// the account through the Model Context Protocol with a KEY the person made in
// Settings. A key:
//   - is shown once, when it is made; only its SHA-256 is stored;
//   - names the account it belongs to, so checking one costs one row read
//     (`portol_<account id, base64url>.<secret>`);
//   - carries an ACCESS level chosen when it is made, and can be revoked.
// The keys are ONE preferences row per account (`mcp_keys`), changed on the
// server under a lock; the generic preferences route refuses the key.

export const MCP_KEYS_PREF = "mcp_keys";
export const MAX_MCP_KEYS = 10;
export const MCP_KEY_NAME_MAX = 60;
export const MCP_TOKEN_PREFIX = "portol_";

/** read: look things up. write: also add and change. full: also delete, merge and undo. */
export const MCP_ACCESS_LEVELS = ["read", "write", "full"] as const;
export type McpAccess = (typeof MCP_ACCESS_LEVELS)[number];

export const MCP_ACCESS_LABELS: Record<McpAccess, { label: string; hint: string }> = {
  read: { label: "Read only", hint: "Can look things up. Changes nothing." },
  write: { label: "Read and add", hint: "Can also add and change records. Cannot delete." },
  full: { label: "Full access", hint: "Can also delete, merge and undo." },
};

export function isMcpAccess(v: unknown): v is McpAccess {
  return typeof v === "string" && (MCP_ACCESS_LEVELS as readonly string[]).includes(v);
}

/** One stored key. `hash` is the SHA-256 (hex) of the whole token. */
export interface StoredMcpKey {
  id: string;
  name: string;
  access: McpAccess;
  hash: string;
  /** The token's last four characters, so the person can tell keys apart. */
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What a screen may see of a key: everything but its hash. */
export type PublicMcpKey = Omit<StoredMcpKey, "hash">;

export function publicMcpKey(k: StoredMcpKey): PublicMcpKey {
  const { hash: _hash, ...rest } = k;
  return rest;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The stored row → keys. An unreadable row or an unusable entry is dropped, never guessed. */
export function parseMcpKeys(raw: unknown): StoredMcpKey[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: StoredMcpKey[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const k = item as Record<string, unknown>;
    if (typeof k.id !== "string" || !k.id || seen.has(k.id)) continue;
    if (typeof k.hash !== "string" || !HEX64.test(k.hash)) continue;
    if (!isMcpAccess(k.access)) continue;
    seen.add(k.id);
    out.push({
      id: k.id,
      name: cleanMcpKeyName(k.name) || "Connection",
      access: k.access,
      hash: k.hash,
      hint: typeof k.hint === "string" ? k.hint.slice(0, 8) : "",
      createdAt: typeof k.createdAt === "string" ? k.createdAt : new Date(0).toISOString(),
      lastUsedAt: typeof k.lastUsedAt === "string" ? k.lastUsedAt : null,
    });
    if (out.length >= MAX_MCP_KEYS) break;
  }
  return out;
}

export function serializeMcpKeys(keys: StoredMcpKey[]): string {
  return JSON.stringify(keys.slice(0, MAX_MCP_KEYS));
}

/** A name a person typed for a key: one line, bounded. */
export function cleanMcpKeyName(v: unknown): string {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MCP_KEY_NAME_MAX);
}

const TOKEN = /^portol_([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{32,64})$/;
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

/** `portol_<account id, base64url>.<secret>`; null without an account id. */
export function formatMcpToken(userId: string, secret: string): string | null {
  if (!userId || userId.length > 128) return null;
  return `${MCP_TOKEN_PREFIX}${b64urlEncode(userId)}.${secret}`;
}

/** The account a token names, or null when it is not shaped like a key at all. */
export function parseMcpToken(token: unknown): { userId: string } | null {
  const m = TOKEN.exec(String(token ?? "").trim());
  if (!m) return null;
  const userId = b64urlDecode(m[1]);
  // The id must round-trip: one account, one spelling of its key.
  if (!userId || b64urlEncode(userId) !== m[1]) return null;
  return { userId };
}

/** May a key with this access run a tool that is read-only / destructive? */
export function accessAllows(access: McpAccess, tool: { readOnly: boolean; destructive: boolean }): boolean {
  if (tool.readOnly) return true;
  if (access === "read") return false;
  if (tool.destructive) return access === "full";
  return true;
}
