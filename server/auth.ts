import { logger } from "./logger";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { Request, Response, NextFunction, Express } from "express";
import { storage, isSupabaseStorage, createScopedStorage, requestStorageContext } from "./storage";
import { runWithActiveScope } from "./active-scope-context";
import { ACTIVE_PROFILE_HEADER, parseActiveProfileIds } from "@shared/active-scope";
import { createSharedRateLimiter } from "./auth-rate-limit";
import { ensureSelfProfile, boundedWait } from "./self-profile-gate";
import { authenticateMcpRequest } from "./mcp-routes";
import { enforceTestRunBoundary } from "./account-environment";

/** How long an account's first request waits for its Self profile. */
const SELF_PROFILE_WAIT_MS = 4000;

// Seed a brand-new user's starter data inside a storage instance scoped to
// THAT user. We deliberately avoid mutating the global storage singleton's
// userId (the old setStorageUserId fallback): under concurrency a second
// request could flip the global between the seed write and a later read,
// crediting data to the wrong account. createScopedStorage returns a dedicated
// SupabaseStorage bound to this userId, so the seed is always isolated.
async function seedNewUser(userId: string): Promise<void> {
  try {
    const scoped = createScopedStorage(userId) as Record<string, any>;
    if (typeof scoped.seedIfEmpty === 'function') {
      await scoped.seedIfEmpty();
    }
  } catch (e) {
    console.error('[auth] seed for new user failed:', e);
  }
}

/**
 * Is this error Postgres' unique-constraint violation (SQLSTATE 23505)?
 *
 * Recognises both the PostgREST/supabase-js error shape (`{ code: "23505" }`)
 * and a plain driver error, plus the message text as a last resort — the
 * wrapper an error arrives in varies by client but the SQLSTATE does not.
 */
export function isUniqueViolation(e: any): boolean {
  if (!e) return false;
  const code = String(e.code ?? e.originalError?.code ?? e.cause?.code ?? "");
  if (code === "23505") return true;
  const text = String(e.message ?? e.details ?? e ?? "");
  return /duplicate key value violates unique constraint/i.test(text);
}

// Track which users have had their self profile checked this session (auto-evict after 1 hour).
// Map insertion order is preserved, so the oldest entry is map.keys().next().value.
const autoProfileCreated = new Map<string, number>();
const AUTO_PROFILE_TTL_MS = 3_600_000; // 1 hour
const AUTO_PROFILE_MAX = 5000;
function hasAutoProfile(userId: string): boolean {
  const ts = autoProfileCreated.get(userId);
  if (!ts) return false;
  if (Date.now() - ts > AUTO_PROFILE_TTL_MS) { autoProfileCreated.delete(userId); return false; }
  return true;
}
function markAutoProfile(userId: string): void {
  // 1) Sweep expired entries first.
  if (autoProfileCreated.size >= AUTO_PROFILE_MAX) {
    const now = Date.now();
    for (const [k, v] of autoProfileCreated) {
      if (now - v > AUTO_PROFILE_TTL_MS) autoProfileCreated.delete(k);
    }
    // 2) If still over the cap (all entries are fresh), evict the oldest
    //    insertion-order entries until we're back under the limit. This
    //    guarantees the map is bounded even under sustained load — the
    //    previous version only purged old entries, so a flood of unique
    //    fresh users could keep the map growing without limit.
    while (autoProfileCreated.size >= AUTO_PROFILE_MAX) {
      const oldestKey = autoProfileCreated.keys().next().value;
      if (oldestKey === undefined) break;
      autoProfileCreated.delete(oldestKey);
    }
  }
  // Re-insert (delete then set) so the user moves to the end of the
  // insertion order, making LRU eviction work correctly.
  autoProfileCreated.delete(userId);
  autoProfileCreated.set(userId, Date.now());
}

// Create a Supabase client with the anon key (for verifying user tokens)
let supabaseAuth: SupabaseClient | null = null;

function getSupabaseAuth(): SupabaseClient | null {
  if (supabaseAuth) return supabaseAuth;
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  supabaseAuth = createClient(url, key);
  return supabaseAuth;
}

/**
 * A client for ONE user sign-in (password check, token refresh), used once and
 * dropped.
 *
 * `getSupabaseAuth()` is the server's own privileged client. Signing a user in
 * ON it made the client carry that user's session: every database call it
 * made afterwards went out as the last person who signed in on that server
 * instance, under their row-level security — the shared sign-in limiter's
 * insert into auth_rate_limits was refused ("new row violates row-level
 * security policy") and the limiter silently fell back to per-instance
 * counting (found 2026-11-27 on the isolated stack, in the server's own log).
 * A sign-in never touches the privileged client now.
 */
function userSessionClient(): SupabaseClient | null {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

// Extend Express Request with user info
declare global {
  namespace Express {
    interface Request {
      userId?: string;
      userEmail?: string;
    }
  }
}

/**
 * Admin gate — must run AFTER authMiddleware so req.userEmail is set.
 * Allowed emails come from `ADMIN_EMAILS` (comma-separated). If unset, the
 * built-in default below is used. To add more admins, set
 * `ADMIN_EMAILS=alice@example.com,bob@example.com` in the environment.
 */
export function isAdminEmail(email: string | undefined | null): boolean {
  const raw = process.env.ADMIN_EMAILS || "tronmoooo@gmail.com";
  const allowed = new Set(
    raw.split(",").map(e => e.trim().toLowerCase()).filter(Boolean)
  );
  const normalized = (email || "").toLowerCase();
  return !!normalized && allowed.has(normalized);
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  // Local SQLite dev mode bypasses auth entirely; mirror that here so
  // /api/cleanup/* stays callable in dev without Supabase configured.
  if (!isSupabaseStorage()) return next();
  if (!isAdminEmail(req.userEmail)) {
    return res.status(403).json({ error: "Admin access required" });
  }
  return next();
}

// ── Token verification cache ────────────────────────────────────────────────
// supabase.auth.getUser(token) is a network round-trip to GoTrue (~50-300ms).
// On a single page load React Query fires 5-10 parallel API calls, each
// repeating this same lookup for the exact same JWT. We cache (token → user)
// for 60 seconds to coalesce those bursts. Revocation still kicks in within
// 60s, and the cache is automatically dropped on any verification error.
type CachedUser = { userId: string; email: string | undefined; expiresAt: number };
const tokenUserCache = new Map<string, CachedUser>();
const TOKEN_CACHE_TTL_MS = 60_000;
const TOKEN_CACHE_MAX = 5000;
function getCachedUser(token: string): CachedUser | null {
  const hit = tokenUserCache.get(token);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) { tokenUserCache.delete(token); return null; }
  return hit;
}
function cacheUser(token: string, userId: string, email: string | undefined): void {
  // Bounded LRU — evict oldest insertion-order entries first.
  while (tokenUserCache.size >= TOKEN_CACHE_MAX) {
    const oldest = tokenUserCache.keys().next().value;
    if (oldest === undefined) break;
    tokenUserCache.delete(oldest);
  }
  tokenUserCache.set(token, { userId, email, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
}
export function clearTokenCache(): void { tokenUserCache.clear(); inFlightLookups.clear(); }

// ── Single-flight token→user resolution ─────────────────────────────────────
// The 60s cache above coalesces bursts AFTER the first lookup populates it. But
// on a COLD cache during first-paint fan-out, React Query fires 5-10 parallel
// API calls before any of them has resolved getUser(token) — so each one issues
// its OWN GoTrue round-trip. Production auth telemetry showed this as the
// GET /user p95 5,247ms tail: N simultaneous cold lookups pile onto one auth
// backend. We de-duplicate by token: the FIRST caller starts the getUser()
// promise and stores it here; every concurrent caller awaits the SAME promise
// instead of issuing its own. The entry is cleared as soon as it settles, so a
// later request (after the 60s cache expires) starts a fresh single flight.
type ResolvedUser = { userId: string; email: string | undefined };
const inFlightLookups = new Map<string, Promise<ResolvedUser | null>>();

// Lightweight, non-PII counters for cache-hit / miss / single-flight coalescing.
// Exposed via getAuthTokenStats() for opt-in instrumentation; never logged here.
const authTokenStats = { hits: 0, misses: 0, coalesced: 0 };
export function getAuthTokenStats(): { hits: number; misses: number; coalesced: number } {
  return { ...authTokenStats };
}
export function resetAuthTokenStats(): void {
  authTokenStats.hits = 0; authTokenStats.misses = 0; authTokenStats.coalesced = 0;
}

// ── Local JWT verification (PERF 2026-07-31) ────────────────────────────────
// supabase.auth.getUser(token) is a NETWORK call to GoTrue — measured p95
// 5,247ms under parallel cold lookups (see the single-flight comment above).
// Supabase access tokens are ordinary HS256 JWTs signed with the project's
// JWT secret, so when SUPABASE_JWT_SECRET is configured (Supabase dashboard →
// Settings → API → JWT secret) we verify them locally in ~0ms and skip GoTrue
// entirely. Trade-off: a revoked session stays valid until the token's `exp`
// (~1h) instead of ≤60s — the same trade-off Supabase documents for JWT-based
// auth, and this codebase already accepted a 60s window via the token cache.
// Unset, misconfigured, or any verification failure → the GoTrue path runs
// exactly as before.
let jwtSecretKey: Uint8Array | null | undefined; // undefined = not yet derived
function getJwtSecretKey(): Uint8Array | null {
  if (jwtSecretKey === undefined) {
    const raw = process.env.SUPABASE_JWT_SECRET?.trim();
    jwtSecretKey = raw && raw.length >= 32 ? new TextEncoder().encode(raw) : null;
  }
  return jwtSecretKey;
}
export async function verifyTokenLocally(token: string): Promise<ResolvedUser | null> {
  const key = getJwtSecretKey();
  if (!key) return null;
  try {
    const { jwtVerify } = await import("jose");
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    // SECURITY: the project's anon and service-role API keys are JWTs signed
    // with this SAME secret. Only a real user session has role
    // "authenticated" and a UUID subject — anything else must fall through to
    // GoTrue (which will reject it) rather than be treated as a user.
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    const role = (payload as any).role;
    if (role !== "authenticated" || !/^[0-9a-f-]{36}$/i.test(sub)) return null;
    const email = typeof (payload as any).email === "string" ? (payload as any).email : undefined;
    return { userId: sub, email };
  } catch {
    return null; // bad signature / expired / malformed — let GoTrue decide
  }
}

/**
 * Resolve a token to a user via (1) the 60s cache, (2) local JWT verification
 * when SUPABASE_JWT_SECRET is set, (3) a shared in-flight lookup, or (4) a
 * fresh getUser() round-trip — in that order. This is the ONE place that calls
 * supabase.auth.getUser for request auth, so a cold fan-out of parallel
 * requests carrying the same JWT collapses to a single GoTrue call.
 * Returns null on any verification failure (caller decides 401 vs anonymous).
 */
/** Accounts deleted through this instance: refused at once (see deleteAuthUser). */
const deletedUserIds = new Set<string>();

/** Access tokens signed out through this instance (token → when to forget it). */
const revokedTokens = new Map<string, number>();
const REVOKED_TOKEN_TTL_MS = 60 * 60 * 1000; // an access token lives at most an hour
export function revokeAccessToken(token: string): void {
  const now = Date.now();
  if (revokedTokens.size > 5000) for (const [t, until] of revokedTokens) if (until < now) revokedTokens.delete(t);
  revokedTokens.set(token, now + REVOKED_TOKEN_TTL_MS);
  tokenUserCache.delete(token);
  inFlightLookups.delete(token);
}
function isRevokedToken(token: string): boolean {
  const until = revokedTokens.get(token);
  if (until === undefined) return false;
  if (until < Date.now()) { revokedTokens.delete(token); return false; }
  return true;
}

async function resolveTokenToUser(token: string): Promise<ResolvedUser | null> {
  if (isRevokedToken(token)) return null;
  const r = await resolveTokenToUserInner(token);
  return r && deletedUserIds.has(r.userId) ? null : r;
}

async function resolveTokenToUserInner(token: string): Promise<ResolvedUser | null> {
  const cached = getCachedUser(token);
  if (cached) { authTokenStats.hits++; return { userId: cached.userId, email: cached.email }; }

  const local = await verifyTokenLocally(token);
  if (local) {
    authTokenStats.hits++;
    cacheUser(token, local.userId, local.email);
    return local;
  }

  const existing = inFlightLookups.get(token);
  if (existing) { authTokenStats.coalesced++; return existing; }

  const supabase = getSupabaseAuth();
  if (!supabase) return null;

  authTokenStats.misses++;
  const lookup = (async (): Promise<ResolvedUser | null> => {
    try {
      const { data: { user }, error } = await supabase.auth.getUser(token);
      if (error || !user) return null;
      cacheUser(token, user.id, user.email);
      return { userId: user.id, email: user.email };
    } catch {
      return null;
    } finally {
      inFlightLookups.delete(token);
    }
  })();
  inFlightLookups.set(token, lookup);
  return lookup;
}

/**
 * Best-effort resolution of the authenticated user from a request's bearer
 * token WITHOUT rejecting when absent/invalid. Returns null instead of a 401 so
 * public endpoints (e.g. /api/warmup) can OPTIONALLY personalize when a valid
 * token is present and otherwise stay anonymous. Reuses the same 60s token
 * cache as authMiddleware so an authed warmup costs no extra GoTrue round-trip.
 *
 * Critically, this never returns the "anonymous" placeholder — callers that
 * pass the result into user-scoped storage/DB queries will therefore never
 * compare the literal string "anonymous" against a uuid column (the source of
 * the production `invalid input syntax for type uuid: "anonymous"` error).
 */
export async function resolveUserFromRequest(
  req: Request,
): Promise<{ userId: string; email: string | undefined } | null> {
  if (!isSupabaseStorage()) return null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.replace("Bearer ", "").trim();
  if (!token || token.length < 20) return null;

  // Shares the 60s cache AND the in-flight single flight with authMiddleware,
  // so an authed warmup costs no extra GoTrue round-trip even under fan-out.
  return resolveTokenToUser(token);
}

/**
 * Auth middleware — extracts user from Supabase JWT in Authorization header.
 * If Supabase is not configured, allows all requests (local dev mode).
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  // The caller's active profile selection (the scope chip they can see) rides
  // on every request as X-Active-Profile-Ids. Parsed ONCE here and carried in
  // an AsyncLocalStorage for the whole request — REST handlers, the chat
  // route's AI tools and the storage layer all read it through
  // getActiveProfileIds(), so a record created while one profile is selected
  // defaults to THAT profile (Rule 6) without every writer re-reading headers.
  const activeProfileIds = parseActiveProfileIds(req.headers[ACTIVE_PROFILE_HEADER] as string | string[] | undefined);

  // If not using Supabase, skip auth (local SQLite mode)
  if (!isSupabaseStorage()) {
    return runWithActiveScope(activeProfileIds, () => next());
  }

  // The MCP endpoint (server/mcp-routes.ts) is reached by outside AI apps
  // with a personal API key or an OAuth access token in the Authorization
  // header — never an app session, and never a credential in the address:
  // there is no `/api/mcp/<anything>` route at all.
  if (req.path === "/mcp") return mcpCredentialAuth(req, res, next);
  if (req.path.startsWith("/mcp/")) {
    return res.status(404).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Not found. The MCP endpoint is /api/mcp; credentials go in the Authorization header." } });
  }
  // OAuth's public endpoints (server/mcp-oauth.ts): a client registering
  // itself, exchanging a code or refreshing a token has no session.
  if (req.path === "/oauth/token" || req.path === "/oauth/register" || req.path === "/oauth/revoke") {
    return next();
  }

  // Allow auth endpoints without auth
  // Note: mounted at /api so req.path is relative (e.g. /auth/config)
  if (req.path.startsWith("/auth/")) {
    return next();
  }

  // Public, no-auth utility endpoints. These MUST be reachable before login so
  // the client can pre-warm the serverless function (pay the cold start while
  // the user is still on the sign-in screen, so the first real request — incl.
  // /api/auth/signin — hits a warm instance instead of timing out with
  // "Load failed"). /version and /client-errors must also work pre-auth.
  // /chat/warmup is the same pre-warm for the SEPARATE AI lambda (api/ai.js)
  // that serves /api/chat — it loads code, touches no user data.
  if (req.path === "/warmup" || req.path === "/chat/warmup" || req.path === "/version" || req.path === "/client-errors") {
    return next();
  }

  // Cron endpoints authenticate via CRON_SECRET (validated inside the handler).
  if (req.path.startsWith("/cron/")) {
    return next();
  }

  // Stripe webhook. There is no user session on a server-to-server callback —
  // it authenticates by verifying Stripe's signature over the RAW body against
  // STRIPE_WEBHOOK_SECRET inside the handler, and resolves the owning user
  // through our own stripe_account_holders / financial_accounts mapping rather
  // than trusting anything in the payload. An unsigned request is rejected
  // there, so skipping the bearer-token check here is safe.
  if (req.path === "/finance/webhook") {
    return next();
  }

  // Public share endpoints — read-only, identified by random share token.
  // The handler looks up artifacts by metadata->>shareToken (no user filter).
  if (req.path.startsWith("/public/")) {
    return next();
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required", code: "AUTH_REQUIRED" });
  }

  const token = authHeader.replace("Bearer ", "").trim();
  // S7 fix: reject empty / obviously-bogus tokens before round-tripping to Supabase.
  // Real Supabase JWTs are 100+ chars; 20 is a safe lower bound that catches
  // `Authorization: Bearer ` (trailing space) and similar malformed inputs.
  if (!token || token.length < 20) {
    return res.status(401).json({ error: "Invalid or expired token", code: "AUTH_INVALID" });
  }
  const supabase = getSupabaseAuth();
  if (!supabase) {
    return res.status(500).json({ error: "Auth not configured" });
  }

  try {
    // Fast path: serve from the 60s token cache when present; otherwise a
    // single shared in-flight lookup (resolveTokenToUser) coalesces the burst
    // of parallel API calls on every page navigation into ONE auth round-trip
    // per token — even when the cache is cold at the start of the fan-out.
    const resolved = await resolveTokenToUser(token);
    if (!resolved) {
      return res.status(401).json({ error: "Invalid or expired token", code: "AUTH_INVALID" });
    }
    const userId = resolved.userId;
    const userEmail = resolved.email;

    // Set user info on request
    req.userId = userId;
    req.userEmail = userEmail;
    const user = { id: userId, email: userEmail } as { id: string; email: string | undefined };

    // A test run (X-Portol-Test-Run) writes only into a TEST account
    // (server/account-environment.ts): 403 TEST_RUN_ON_PRODUCTION_ACCOUNT
    // otherwise, so no suite can write into a real person's account.
    if (!(await enforceTestRunBoundary(req, res, userId))) return;

    // Create a per-request storage instance scoped to this user's ID.
    // This eliminates the global singleton race condition (C-1 security fix).
    // The legacy setUserId is kept as a fallback for any code paths that
    // don't go through the AsyncLocalStorage context.
    const scopedStorage = createScopedStorage(user.id);

    // Run the rest of the request within the scoped storage context.
    // All code that reads `storage` via the proxy will automatically
    // get this user-scoped instance instead of the global singleton.
    // 
    // IMPORTANT: next() is called inside run() (directly, or from a promise
    // continuation, which keeps the AsyncLocalStorage context) so Express's
    // middleware chain executes within the scoped-storage context. An
    // account's first request waits — bounded — for its Self profile.
    requestStorageContext.run(scopedStorage, () => {
      // Same scope for every authenticated request, /api/chat included.
      const go = () => runWithActiveScope(activeProfileIds, () => next());
      if (hasAutoProfile(user.id)) return go();
      // The account's Self exists before its request is answered
      // (server/self-profile-gate.ts): parallel first requests share one
      // creation, and the wait is bounded so a slow database never holds a
      // request. A lost race against another instance is the unique index
      // doing its job (production audit 2026-07-29), not a failure.
      const ready = ensureSelfProfile(user.id, user.email, storage as any, {
        isDone: hasAutoProfile,
        markDone: markAutoProfile,
        isUniqueViolation,
        onError: (e) => console.error('[auth] Auto-profile creation failed:', e),
      });
      boundedWait(ready, SELF_PROFILE_WAIT_MS).then(go, go);
    });
  } catch (err: any) {
    console.error("Auth middleware error:", err);
    return res.status(401).json({ error: "Authentication failed", code: "AUTH_ERROR" });
  }
}

// ── Credential auth for /api/mcp ────────────────────────────────────────────
async function mcpCredentialAuth(req: Request, res: Response, next: NextFunction) {
  // A CORS preflight carries no credential.
  if (req.method === "OPTIONS") return next();
  const auth = await authenticateMcpRequest(req, res);
  if (!auth) return; // answered: 401 / 429 / 503
  req.userId = auth.userId;
  (req as any).mcpAuth = auth;
  // The same test-run boundary as an app session (server/account-environment.ts).
  if (!(await enforceTestRunBoundary(req, res, auth.userId))) return;
  const scopedStorage = createScopedStorage(auth.userId);
  // The route sets the profile scope from the connection's grant.
  requestStorageContext.run(scopedStorage, () => runWithActiveScope(null as any, () => next()));
}

/**
 * Register auth-related API endpoints
 */
/**
 * Decode a JWT payload WITHOUT verifying it. Only for reading claims off a
 * token that has already been validated by supabase.auth.getUser().
 */
function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const part = String(token).split(".")[1];
    if (!part) return null;
    const json = Buffer.from(part, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * True when the session behind `accessToken` was created by a link e-mailed
 * to the account's address — which is what a password reset proves: control
 * of the mailbox. Supabase lists the authentication methods that produced a
 * session in the JWT `amr` claim as `[{ method, timestamp }]`.
 *
 * The emailed reset link is followed through `/auth/v1/verify?type=recovery`,
 * and the session GoTrue issues there carries `method: "otp"` — a ONE-TIME
 * link, not "recovery" (that name appears only when the link is exchanged in
 * the PKCE flow). This check used to accept "recovery" alone, so EVERY real
 * reset link was refused with "Invalid or expired reset token": password reset
 * by e-mail did not work (found 2026-11-27 by the first end-to-end run of the
 * flow, on the isolated stack — no earlier test followed a real link).
 *
 * Accepted: a session created ONLY by an e-mailed link ("recovery", "otp",
 * "magiclink"), and created recently. Refused, as before: any session that
 * involved a password or an OAuth sign-in — those must not set a new password
 * without the current one (that is /api/auth/change-password).
 */
export const RESET_LINK_METHODS: ReadonlySet<string> = new Set(["recovery", "otp", "magiclink"]);
export const RESET_SESSION_MAX_AGE_S = 60 * 60;
export function isRecoverySession(accessToken: string, nowMs: number = Date.now()): boolean {
  const payload = decodeJwtPayload(accessToken);
  const amr: Array<{ method: string; timestamp: number | null }> = (Array.isArray(payload?.amr) ? payload!.amr : [])
    .map((m: any) => (typeof m === "string" ? { method: m, timestamp: null } : { method: String(m?.method ?? ""), timestamp: Number.isFinite(Number(m?.timestamp)) ? Number(m.timestamp) : null }))
    .filter((m: { method: string }) => m.method);
  if (amr.length === 0) return false;
  if (!amr.every((m) => RESET_LINK_METHODS.has(m.method))) return false;
  // Fresh: the link was followed within the hour (the claim's own time when
  // it has one, else the token's issue time).
  const at = Math.max(...amr.map((m) => m.timestamp ?? Number(payload?.iat ?? 0)));
  return at > 0 && nowMs / 1000 - at <= RESET_SESSION_MAX_AGE_S;
}

/**
 * The client IP for rate limiting. Both entries set `trust proxy` to 1, so
 * Express derives req.ip from the X-Forwarded-For value written by the ONE
 * trusted hop in front of us (Vercel's edge) and ignores anything a client
 * prepends. Never read X-Forwarded-For directly here: a caller can set that
 * header to anything, which would let them dodge every per-IP limit.
 */
export function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
function validEmail(v: unknown): v is string {
  return typeof v === "string" && v.length <= 320 && EMAIL_RE.test(v.trim());
}
function validNewPassword(v: unknown): v is string {
  return typeof v === "string" && v.length >= PASSWORD_MIN && v.length <= PASSWORD_MAX;
}

export function registerAuthRoutes(app: Express) {
  // Per-IP rate limiter for auth endpoints. Bounded so a flood of unique
  // IPs (e.g. a botnet probing /api/auth/login) cannot grow this map
  // without limit.
  const authRateLimits = new Map<string, { count: number; resetAt: number }>();
  const AUTH_RATE_LIMIT_MAX = 5000;
  function checkAuthRateLimit(ip: string, max = 10, windowMs = 60000): boolean {
    const now = Date.now();
    const entry = authRateLimits.get(ip);
    if (!entry || now > entry.resetAt) {
      if (authRateLimits.size >= AUTH_RATE_LIMIT_MAX) {
        // Drop expired entries first.
        for (const [k, v] of authRateLimits) {
          if (now > v.resetAt) authRateLimits.delete(k);
          if (authRateLimits.size < AUTH_RATE_LIMIT_MAX) break;
        }
        // If still at the cap (all entries fresh), evict oldest by
        // insertion order until back under the cap.
        while (authRateLimits.size >= AUTH_RATE_LIMIT_MAX) {
          const oldestKey = authRateLimits.keys().next().value;
          if (oldestKey === undefined) break;
          authRateLimits.delete(oldestKey);
        }
      }
      authRateLimits.set(ip, { count: 1, resetAt: now + windowMs });
      return false;
    }
    entry.count++;
    return entry.count > max;
  }

  // The Map above is per serverless instance, so on its own it never trips in
  // production (attempts are spread across instances). The sensitive endpoints
  // also count in the database, which every instance shares. Fail-open: if the
  // shared store is unavailable the in-memory answer stands (auth-rate-limit.ts).
  const sharedOverLimit = createSharedRateLimiter(() => getSupabaseAuth());
  async function overAuthLimit(scope: string, id: string, max: number, windowMs: number): Promise<boolean> {
    const local = checkAuthRateLimit(id, max, windowMs);
    const shared = await sharedOverLimit(scope, id, max, windowMs);
    return local || shared;
  }

  // Optional Cloudflare Turnstile verification. No-op if CAPTCHA_SECRET is
  // not set, so the endpoint keeps working in dev/local environments.
  async function verifyCaptcha(token: string | undefined, remoteIp: string): Promise<boolean> {
    const secret = process.env.CAPTCHA_SECRET;
    if (!secret) return true;
    if (!token) return false;
    try {
      const params = new URLSearchParams({ secret, response: token, remoteip: remoteIp });
      const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      const json = await resp.json() as { success?: boolean };
      return !!json.success;
    } catch {
      return false;
    }
  }

  // Sign up with email/password
  app.post("/api/auth/signup", async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (await overAuthLimit("signup", clientIp, 5, 300000)) { // 5 signups per 5 minutes per IP
      return res.status(429).json({ error: "Too many signup attempts. Please wait and try again." });
    }

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { email, password, captchaToken } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password required" });
    }
    if (!validEmail(email)) {
      return res.status(400).json({ error: "Enter a valid email address" });
    }
    if (!validNewPassword(password)) {
      return res.status(400).json({ error: `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters` });
    }

    // Per-email rate limit (stops one IP from cycling addresses, and stops
    // distributed attackers from hammering a single target email).
    if (await overAuthLimit("signup_email", `signup_email:${email.toLowerCase()}`, 3, 3600000)) {
      return res.status(429).json({ error: "Too many signup attempts for this email. Please wait and try again." });
    }

    // Optional CAPTCHA — only enforced when CAPTCHA_SECRET is configured.
    const captchaOk = await verifyCaptcha(captchaToken, clientIp);
    if (!captchaOk) {
      return res.status(400).json({ error: "Captcha verification failed" });
    }

    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // Auto-confirm for now (no email verification)
    });

    if (error) {
      return res.status(400).json({ error: "Authentication failed" });
    }

    // Sign in immediately to get a session
    const { data: signInData, error: signInError } = await (userSessionClient() ?? supabase).auth.signInWithPassword({
      email,
      password,
    });

    if (signInError) {
      return res.status(400).json({ error: "Invalid email or password" });
    }

    // Seed data for the new user (scoped to that user — never via the global singleton)
    await seedNewUser(data.user.id);

    res.json({
      user: { id: data.user.id, email: data.user.email },
      session: {
        access_token: signInData.session?.access_token,
        refresh_token: signInData.session?.refresh_token,
        expires_at: signInData.session?.expires_at,
      },
    });
  });

  // Sign in with email/password
  app.post("/api/auth/signin", async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (await overAuthLimit("signin", clientIp, 10, 60000)) {
      return res.status(429).json({ error: "Too many login attempts. Please wait a minute and try again." });
    }

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { email, password } = req.body || {};
    if (!email || !password || typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Email and password required" });
    }

    const { data, error } = await (userSessionClient() ?? supabase).auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      return res.status(400).json({ error: "Authentication failed" });
    }

    res.json({
      user: { id: data.user.id, email: data.user.email },
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_at: data.session.expires_at,
      },
    });
  });

  // Refresh token
  app.post("/api/auth/refresh", async (req: Request, res: Response) => {
    // Refresh tokens are long-lived bearer secrets; an attacker guessing or
    // replaying them gets the same per-IP throttle as password guessing.
    if (checkAuthRateLimit(`refresh:${getClientIp(req)}`, 60, 60000)) {
      return res.status(429).json({ error: "Too many requests. Please wait and try again." });
    }
    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { refresh_token } = req.body || {};
    if (!refresh_token || typeof refresh_token !== "string") {
      return res.status(400).json({ error: "Refresh token required" });
    }

    const { data, error } = await (userSessionClient() ?? supabase).auth.refreshSession({ refresh_token });
    if (error || !data.session) {
      // Never echo the upstream error: it names why the token failed, which
      // helps an attacker distinguish a revoked token from a malformed one.
      return res.status(401).json({ error: "Session expired" });
    }

    res.json({
      user: { id: data.user?.id, email: data.user?.email },
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_at: data.session.expires_at,
      },
    });
  });

  // Get current user
  app.get("/api/auth/me", async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return res.status(401).json({ error: "Not authenticated" });

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const token = authHeader.slice("Bearer ".length).trim();
    if (!token || token.length < 20) return res.status(401).json({ error: "Invalid token" });
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) {
      return res.status(401).json({ error: "Invalid token" });
    }

    res.json({ user: { id: user.id, email: user.email } });
  });

  // Sign out (client-side handles clearing tokens, but server can help)
  // Sign-out ends the session on the SERVER too: the session's refresh token
  // is revoked at the auth service (this device's session only; other devices
  // stay signed in), and the access token is refused by this instance at
  // once. It used to answer success and do nothing, so a copied token and its
  // refresh token outlived "Sign out". Known limit (as for account deletion):
  // another instance that verifies tokens locally accepts the access token
  // until it expires (≤1 h); it can no longer be refreshed anywhere.
  app.post("/api/auth/signout", async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.split(" ")[1] : "";
    if (!token) return res.json({ success: true, revoked: false });
    // Only a token that IS a session is revoked: never act on a made-up one.
    const who = await resolveTokenToUser(token).catch(() => null);
    if (!who) return res.json({ success: true, revoked: false });
    revokeAccessToken(token);
    let revoked = false;
    try {
      const supabase = getSupabaseAuth();
      const out = await (supabase?.auth.admin as any)?.signOut?.(token, "local");
      revoked = !!out && !out.error;
    } catch { revoked = false; }
    res.json({ success: true, revoked });
  });

  // Change password (authenticated)
  app.post("/api/auth/change-password", async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (await overAuthLimit("change_password", clientIp, 5, 300000)) {
      return res.status(429).json({ error: "Too many password change attempts. Please wait and try again." });
    }

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return res.status(401).json({ error: "Not authenticated" });
    const token = authHeader.split(" ")[1];

    const { currentPassword, newPassword } = req.body || {};
    if (!validNewPassword(newPassword)) {
      return res.status(400).json({ error: `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters` });
    }
    if (!currentPassword || typeof currentPassword !== "string") {
      return res.status(400).json({ error: "Current password is required" });
    }

    // Get user ID + email from token
    const { data: { user }, error: getUserErr } = await supabase.auth.getUser(token);
    if (getUserErr || !user || !user.email) return res.status(401).json({ error: "Invalid session" });

    // Verify the current password by attempting a sign-in. This guarantees only
    // the owner of the account can rotate the password — without this check, a
    // stolen access token alone would be enough to take over the account.
    const { error: verifyErr } = await (userSessionClient() ?? supabase).auth.signInWithPassword({
      email: user.email,
      password: currentPassword,
    });
    if (verifyErr) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    // Use admin API to update password
    const { error } = await supabase.auth.admin.updateUserById(
      user.id,
      { password: newPassword }
    );

    if (error) {
      console.error("[auth] change-password update failed:", error.message);
      return res.status(400).json({ error: "Could not update password" });
    }
    res.json({ success: true });
  });

  // Forgot password — sends a reset link email via Supabase
  app.post("/api/auth/forgot-password", async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (await overAuthLimit("forgot_password", clientIp, 3, 300000)) {
      return res.status(429).json({ error: "Too many reset requests. Please wait and try again." });
    }

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { email } = req.body || {};
    if (!validEmail(email)) {
      return res.status(400).json({ error: "Email is required" });
    }

    // Sanitize redirect URL — only allow our known domain
    const envOrigins = process.env.ALLOWED_ORIGINS?.split(',').map(s => s.trim()) || [];
    const allowedOrigins = [...envOrigins, 'https://portol.me', 'http://localhost:5000'];
    const origin = String(req.headers.origin || '');
    const safeOrigin = allowedOrigins.includes(origin) ? origin : 'https://portol.me';

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${safeOrigin}/#/reset-password`,
    });

    if (error) {
      return res.status(400).json({ error: "Failed to send reset email" });
    }

    res.json({ success: true, message: "Check your email for a reset link" });
  });

  // Reset password — updates password using the access token from the reset link.
  // Only a token minted by the recovery flow is accepted (see isRecoverySession).
  app.post("/api/auth/reset-password", async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    if (await overAuthLimit("reset_password", clientIp, 5, 300000)) {
      return res.status(429).json({ error: "Too many reset attempts. Please wait and try again." });
    }

    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { access_token, password } = req.body || {};
    if (!access_token || typeof access_token !== "string" || !password) {
      return res.status(400).json({ error: "Access token and new password are required" });
    }
    if (!validNewPassword(password)) {
      return res.status(400).json({ error: `Password must be ${PASSWORD_MIN}-${PASSWORD_MAX} characters` });
    }

    // Use the access token to set the user context, then update password
    const { data: { user }, error: userError } = await supabase.auth.getUser(access_token);
    if (userError || !user) {
      return res.status(401).json({ error: "Invalid or expired reset token" });
    }
    // The token must come from the recovery flow (the emailed reset link), not
    // from an ordinary sign-in. getUser() validates ANY session token, so
    // without this check a stolen or leaked access token alone was enough to
    // rotate the password — the exact hole change-password closes above by
    // re-verifying the current password. Supabase records how a session was
    // created in the JWT's `amr` claim; a reset link yields method "recovery".
    if (!isRecoverySession(access_token)) {
      console.warn("[auth] reset-password rejected: token is not a recovery session");
      return res.status(401).json({ error: "Invalid or expired reset token" });
    }

    const { error } = await supabase.auth.admin.updateUserById(user.id, {
      password,
    });

    if (error) {
      return res.status(400).json({ error: "Authentication failed" });
    }

    res.json({ success: true, message: "Password has been reset successfully" });
  });

  // Exchange OAuth tokens (handles redirect from Supabase after Google sign-in)
  app.post("/api/auth/callback", async (req: Request, res: Response) => {
    // Every call verifies a token upstream and may seed a new account, so it
    // gets the same per-IP throttle as sign-in.
    if (checkAuthRateLimit(`callback:${getClientIp(req)}`, 20, 60000)) {
      return res.status(429).json({ error: "Too many requests. Please wait and try again." });
    }
    const supabase = getSupabaseAuth();
    if (!supabase) return res.status(500).json({ error: "Supabase not configured" });

    const { access_token, refresh_token } = req.body || {};
    if (!access_token || typeof access_token !== "string") {
      return res.status(400).json({ error: "Access token required" });
    }
    if (refresh_token != null && typeof refresh_token !== "string") {
      return res.status(400).json({ error: "Invalid refresh token" });
    }

    try {
      // Verify the token and get the user
      const { data: { user }, error } = await supabase.auth.getUser(access_token);
      if (error || !user) {
        return res.status(401).json({ error: "Invalid token from OAuth callback" });
      }

      // Seed data for brand-new users (first-time Google sign-in creates a new account)
      await seedNewUser(user.id);

      res.json({
        user: { id: user.id, email: user.email },
        session: {
          access_token,
          refresh_token,
          expires_at: null, // Will be refreshed as needed
        },
      });
    } catch (err: any) {
      console.error("OAuth callback error:", err);
      return res.status(500).json({ error: "OAuth callback failed" });
    }
  });

  // Check if auth is required (helps frontend decide to show login)
  app.get("/api/auth/config", async (_req: Request, res: Response) => {
    res.json({
      authRequired: isSupabaseStorage(),
      supabaseUrl: process.env.VITE_SUPABASE_URL || null,
      supabaseAnonKey: process.env.VITE_SUPABASE_ANON_KEY || null,
    });
  });
}

// ── Permanent account deletion helpers (server/account-deletion.ts) ─────────
/**
 * Re-check the person behind a session before something irreversible: an
 * e-mail account proves its password; an account with no password (Google)
 * proves a sign-in in the last 10 minutes. Answers why it refused, or null.
 */
export async function reauthenticateForDeletion(token: string, password: unknown): Promise<{ userId: string; email: string | null } | { refused: string; status: number }> {
  const supabase = getSupabaseAuth();
  if (!supabase) return { refused: "Auth is not configured", status: 500 };
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return { refused: "Invalid session", status: 401 };
  const provider = String((user.app_metadata as any)?.provider || "email");
  if (provider === "email") {
    if (typeof password !== "string" || !password) return { refused: "Your password is required to delete the account", status: 400 };
    if (!user.email) return { refused: "Invalid session", status: 401 };
    const { error: wrong } = await (userSessionClient() ?? supabase).auth.signInWithPassword({ email: user.email, password });
    if (wrong) return { refused: "That password is not correct", status: 401 };
  } else {
    let iat = 0;
    try { iat = Number(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).iat) || 0; } catch { iat = 0; }
    if (!iat || Date.now() / 1000 - iat > 600) return { refused: "Sign in again (within the last 10 minutes) to delete the account", status: 401 };
  }
  return { userId: user.id, email: user.email ?? null };
}

/** Remove the sign-in itself. Called only after the account's data is gone. */
export async function deleteAuthUser(userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = getSupabaseAuth();
  if (!supabase) return { ok: false, error: "Auth is not configured" };
  const { error } = await supabase.auth.admin.deleteUser(userId);
  if (error) return { ok: false, error: error.message };
  // Sign every session of the account out (no refresh), and refuse it on this
  // instance at once. An access token already issued is verified locally until
  // it expires (≤1 h) on other instances — the client signs out immediately.
  try { await (supabase.auth.admin as any).signOut?.(userId, "global"); } catch { /* best effort */ }
  deletedUserIds.add(userId);
  return { ok: true };
}
