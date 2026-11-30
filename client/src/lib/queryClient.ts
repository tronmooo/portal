import { beginSubmission, isKeyedSubmission, SUBMISSION_KEY_HEADER } from "./submission-key";
import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { decodeSessionUserId, selectHydratableEntries } from "./cache-isolation";
import { bootstrapSeedEntries, projectBootstrapShell } from "./bootstrap-seed-keys";
import { writeStarted, writeSettled } from "./write-clock";
import { observeServerVersions, domainsBehind, resetServerVersions, restoreServerVersions, serverVersionsSnapshot, SERVER_VERSION_HEADER } from "./server-versions";
import { getProfileFilterSnapshot } from "./profileFilter";
import { ACTIVE_PROFILE_HEADER } from "@shared/active-scope";
import { decodeVersionMap, encodeVersionMap, EPOCH_KEY } from "@shared/cache-domains";
import { readAllowed, recordRead, isServerFailure, resetReadBreaker } from "./read-breaker";
import { syncLog } from "@shared/sync-log";

const API_BASE = "__PORT_5000__".startsWith("__") ? "" : "__PORT_5000__";

/** Detect browser timezone once and reuse across all requests */
export const BROWSER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles';

/**
 * The profile scope the user is looking at RIGHT NOW, sent on every request.
 *
 * QA report 2026-07-29 PROP-005: with `Mike` selected, Add Expense wrote the
 * row into the self profile's ledger. Each create surface resolved the owner
 * on its own — so any surface that forgot (or whose profile list hadn't loaded
 * yet) silently fell back to self, and the row landed in the wrong person's
 * ledger with no error. Carrying the scope on the wire lets the server apply
 * the invariant once, for every writer, instead of trusting N call sites.
 *
 * Read straight from the store snapshot: the header always reflects the same
 * value `useProfileScope()` is rendering, with no extra subscription to keep
 * in sync.
 */
function activeProfileHeader(): Record<string, string> {
  try {
    const snap = getProfileFilterSnapshot();
    if (snap.mode !== "selected" || snap.selectedIds.length === 0) return {};
    return { [ACTIVE_PROFILE_HEADER]: snap.selectedIds.join(",") };
  } catch {
    return {}; // store not ready (SSR/tests) — server keeps its old defaulting
  }
}

/* ─── Read-your-writes token ──────────────────────────────────────────────
   The server stamps its per-user response-cache keys with a data VERSION, and
   each serverless instance memoizes that version for ~2s. So a refetch fired
   right after a write could land on an instance whose memo was still pre-write,
   be served the pre-write cached response, and have React Query store it as
   FRESH for a full staleTime — the "AI said it saved, the page doesn't show it
   until I refresh" bug.

   A mutating response now hands back the post-write version; we send it on
   every subsequent request so any instance computes the post-write key
   regardless of its own memo. Monotonic (a stale response can never walk it
   backwards) and deliberately in-memory only: persisting it would let a version
   outlive its session and pin the cache key forever. */
let knownDataVersions: Record<string, number> = {};

/**
 * Record the versions a mutating response handed back. Monotonic PER DOMAIN —
 * a response that arrives out of order can never walk one backwards.
 *
 * The token is a map rather than a single number because the server no longer
 * keys its caches on one counter: a write moves only the domains it touched, so
 * telling an instance "the liabilities are at 9" must not also claim the
 * trackers moved. Accepts a bare number too, which is what an older server
 * sends mid-deploy, and reads it as the account-wide epoch.
 */
export function noteDataVersion(version: unknown): void {
  if (version === null || version === undefined || version === "") return;
  const incoming = decodeVersionMap(version);
  for (const [domain, v] of Object.entries(incoming)) {
    if (Number.isFinite(v) && v > (knownDataVersions[domain] ?? 0)) knownDataVersions[domain] = v;
  }
}

/**
 * A version map the server sent with a response. Domains that rose because of
 * another device are read again (lib/server-versions.ts); and the map is noted,
 * so this tab's next reads are keyed past any pre-write cache entry.
 */
/*
 * A "behind" answer is read again at most once per backoff window per domain
 * (5 s, doubling to 5 min), and the window resets once that domain answers
 * current. Unbounded, a server that kept answering behind — the 2026-11-29
 * incident: a failed version lookup labelled every answer "tasks:1000" — made
 * every open tab re-read every list as fast as the answers came back, ~135
 * reads a second from one account, until the database stopped answering.
 * Guard: tests/sync-version-loop.test.ts.
 */
const BEHIND_REREAD_FIRST_MS = 5_000;
const BEHIND_REREAD_MAX_MS = 300_000;
const behindBackoff = new Map<string, { next: number; wait: number }>();
function gateBehindRereads(behind: string[], raw: unknown): string[] {
  const now = Date.now();
  const behindSet = new Set(behind);
  // A domain this answer is current in has caught up: its backoff starts over.
  for (const d of Object.keys(decodeVersionMap(raw))) if (!behindSet.has(d)) behindBackoff.delete(d);
  const out: string[] = [];
  for (const d of behind) {
    const b = behindBackoff.get(d);
    if (b && now < b.next) continue;
    const wait = b ? Math.min(b.wait * 2, BEHIND_REREAD_MAX_MS) : BEHIND_REREAD_FIRST_MS;
    behindBackoff.set(d, { next: now + wait, wait });
    out.push(d);
  }
  return out;
}

export function noteServerVersions(raw: unknown, ownDomains?: readonly string[] | null, opts: { read?: boolean } = {}): void {
  if (raw === null || raw === undefined || raw === "") return;
  if (opts.read) {
    // A read answered from behind what this tab has seen may predate another
    // device's write (server-versions.ts domainsBehind): read those domains
    // again — after this answer is stored, or the invalidation is absorbed by
    // the very fetch it should repeat.
    let behind: string[] = [];
    try { behind = gateBehindRereads(domainsBehind(raw), raw); } catch { behind = []; }
    if (behind.length > 0) {
      syncLog("invalidate", "a read answered from before a known write", { domains: behind });
      setTimeout(() => {
        void import("./cache-bus").then(({ invalidateDomainsFromServer }) => invalidateDomainsFromServer(behind)).catch(() => undefined);
      }, 50);
    }
  }
  let moved: string[] = [];
  try { moved = observeServerVersions(raw, { ownDomains }); } catch { return; }
  noteDataVersion(raw);
  if (moved.length === 0) return;
  syncLog("invalidate", "another device wrote", { domains: moved });
  void import("./cache-bus").then(({ invalidateDomainsFromServer }) => invalidateDomainsFromServer(moved)).catch(() => undefined);
}

export function getKnownDataVersion(): number {
  return knownDataVersions[EPOCH_KEY] ?? 0;
}

export function getKnownDataVersions(): Record<string, number> {
  return { ...knownDataVersions };
}

/** Reset on sign-out / account switch — one user's version must not key another's reads. */
export function clearDataVersion(): void {
  knownDataVersions = {};
  behindBackoff.clear();
  resetReadBreaker();
  resetServerVersions();
}

/* Did the most recent write come back with a server change manifest?
   The global mutation default below used to mark EVERY /api/* query in the app
   stale after any mutation. With refetchOnMount that armed a cold refetch on
   every screen the user visited next, so the next page rendered its pre-write
   payload while quietly refetching — the "I navigated and it still showed the
   old number" report. When a manifest handled the write we know precisely
   which domains moved and have already invalidated them, so the blanket sweep
   is pure harm and is skipped. Without a manifest it is still the safety net. */
let lastManifestAppliedAt = 0;
export function noteManifestApplied(): void { lastManifestAppliedAt = Date.now(); }
/** A manifest applied within the window that this mutation could have used. */
function manifestHandledRecently(): boolean { return Date.now() - lastManifestAppliedAt < 2000; }

function dataVersionHeader(): Record<string, string> {
  const encoded = encodeVersionMap(knownDataVersions);
  return encoded ? { "X-Data-Version": encoded } : {};
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    // Try to parse the body as JSON and extract a friendly message.
    // Server convention: { error: "msg" } or { error: { issues: [{ message }, ...] } } from Zod.
    let friendly = text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const e = parsed.error;
        if (typeof e === 'string') friendly = e;
        else if (e && Array.isArray(e.issues) && e.issues[0]?.message) friendly = e.issues.map((i: any) => i.message).filter(Boolean).join('; ');
        else if (e && typeof e === 'object' && typeof e.message === 'string') friendly = e.message;
        else if (typeof parsed.message === 'string') friendly = parsed.message;
      }
    } catch {
      // Not JSON — keep raw text
    }
    throw new Error(`${res.status}: ${friendly}`);
  }
}

const DEFAULT_TIMEOUT_MS = 60000; // 60s timeout — long enough for document file fetches (base64 PDFs/images can be MBs) but bounded so a truly hung request can't freeze the UI forever
const DOC_TIMEOUT_MS = 90000; // 90s for document binary fetches — file_data can be very large
const CHAT_TIMEOUT_MS = 170000; // 170s for chat — heavy multi-action queries make several AI rounds. Server function budget (vercel.json maxDuration) is 300s, so the client waits comfortably longer than a typical heavy request instead of aborting at the old 120s while the server was still working.
// Valuation refresh / Look up value: itemized market research runs several web
// searches on the 300s AI function (vercel.json rewrites these two routes).
const VALUATION_TIMEOUT_MS = 150000;
const SEARCH_TIMEOUT_MS = 15000; // 15s for ⌘K search — must fail fast with an error state, never spin for the full 60s default.

/*
 * ONE SUBMISSION, ONE REQUEST (integrity run, 2026-11-28). A double click or a
 * double tap lands two clicks before React re-renders the button as disabled,
 * so a form's `isPending` guard reads false twice and the same create is sent
 * twice: two identical goals from the goal form, two assets from the Net worth
 * sheet's "Add asset" (and earlier the account, child-asset and ownership
 * forms, each patched locally with a ref). Fixed here, once, for every form:
 * a write identical to one still IN FLIGHT (same method, URL and body) is the
 * same submission — it is not sent again, and its caller gets the first one's
 * answer (a clone, so each caller reads its own body; a failure rejects both).
 * Once the first is answered, an identical write is a NEW submission and goes
 * out (I14: two identical purchases are allowed). The per-submission
 * Idempotency-Key of a transaction (lib/submission-key.ts) still rides on the
 * one request that is sent.
 * Guard: tests/sync-devices-reload-and-double-submit.test.ts.
 */
interface InFlightWrite { joiners: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> }
const inFlightWrites = new Map<string, InFlightWrite>();

/** Sign-out / account switch: a write the previous session still has in the
 *  air must never answer one the next session sends (and tests). Its own
 *  caller still gets its answer. */
export function abandonInFlightWrites(): void { inFlightWrites.clear(); }

function sameSubmissionKey(method: string, url: string, data: unknown): string | null {
  try {
    return `${method.toUpperCase()} ${url} ${data === undefined ? "" : JSON.stringify(data)}`;
  } catch { return null; /* not serialisable: never treated as a repeat */ }
}

function cloneForJoiner(res: Response): Response {
  return typeof (res as any)?.clone === "function" ? res.clone() : res;
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  if (method.toUpperCase() === "GET") return sendApiRequest(method, url, data);
  const key = sameSubmissionKey(method, url, data);
  if (key === null) return sendApiRequest(method, url, data);
  const running = inFlightWrites.get(key);
  if (running) {
    syncLog("mutation", `joined in-flight ${method.toUpperCase()} (same submission)`);
    return new Promise<Response>((resolve, reject) => { running.joiners.push({ resolve, reject }); });
  }
  const mine: InFlightWrite = { joiners: [] };
  inFlightWrites.set(key, mine);
  const done = () => { if (inFlightWrites.get(key) === mine) inFlightWrites.delete(key); };
  let res: Response;
  try {
    res = await sendApiRequest(method, url, data);
  } catch (err) {
    done();
    for (const j of mine.joiners) j.reject(err);
    throw err;
  }
  done();
  // Clone before the first caller can read the body: an unread response can be
  // cloned any number of times; a read one cannot.
  for (const j of mine.joiners) {
    try { j.resolve(cloneForJoiner(res)); } catch (e) { j.reject(e); }
  }
  return res;
}

async function sendApiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const timeoutMs = (url.includes('/api/chat') || url.includes('/api/upload') || url.includes('/api/smart-fill') || url.includes('/api/workspace/') || url.includes('/api/nutrition/')) ? CHAT_TIMEOUT_MS
    : (url.includes('/api/documents/')) ? DOC_TIMEOUT_MS
    // Search must fail fast: a spinner that hangs for the full 60s default reads
    // as "search is broken". 15s is well beyond a healthy query yet bounded.
    : (url.includes('/api/search')) ? SEARCH_TIMEOUT_MS
    : (/\/api\/profiles\/[^/]+\/(valuation\/refresh|lookup-value)/.test(url)) ? VALUATION_TIMEOUT_MS
    : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const isWrite = method.toUpperCase() !== "GET";
  // Dev/test instrumentation (silent in production). Ids are elided from the
  // path: the log is about which KIND of write ran, not which row.
  const logPath = isWrite ? url.split("?")[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id") : "";
  if (isWrite) syncLog("mutation", `start ${method.toUpperCase()} ${logPath}`);
  // A read that started before this write is answered may hold pre-write data (lib/write-clock.ts).
  if (isWrite) writeStarted();
  const submission = isKeyedSubmission(method, url) ? beginSubmission(method, url, data) : null;
  try {
    // Document file GETs may 302 to a cross-origin storage CDN. fetch re-sends
    // request headers to the redirect target, and custom headers would force a
    // CORS preflight there — so keep these requests header-clean (the file
    // route needs neither the timezone nor the active-profile hint).
    const isDocFileFetch = /\/api\/documents\/[^/]+\/file/.test(url);
    const headers: Record<string, string> = isDocFileFetch
      ? {}
      : { "X-Timezone": BROWSER_TIMEZONE, ...activeProfileHeader(), ...dataVersionHeader() };
    if (data) headers["Content-Type"] = "application/json";
    // A transaction's create carries the key of its submission, so a double
    // tap or a retry after a timeout is the SAME expense and a deliberate
    // second Add is a new one (lib/submission-key.ts).
    if (submission) headers[SUBMISSION_KEY_HEADER] = submission.key;
    const res = await fetch(`${API_BASE}${url}`, {
      method,
      headers,
      body: data ? JSON.stringify(data) : undefined,
      signal: controller.signal,
    });
    // The server answered (saved or refused): this submission is over.
    submission?.settle(true);
    try { await throwIfResNotOk(res); } catch (e: any) {
      if (isWrite) syncLog("mutation", `failure ${method.toUpperCase()} ${logPath}`, { status: res.status });
      throw e;
    }
    if (isWrite) syncLog("mutation", `success ${method.toUpperCase()} ${logPath}`, { status: res.status });
    // Every write in the app goes through this one function, so this is the
    // single place that can make ALL of them behave like the chat path:
    //   · learn the post-write data version, so the refetch this write triggers
    //     cannot be served pre-write data by another server instance;
    //   · apply the written row to every cached list that shows it, so the
    //     change appears everywhere immediately instead of after a round trip.
    // Both are best-effort by construction: a response we do not recognise is
    // left completely alone.
    if (method.toUpperCase() === "GET") noteServerVersions(res.headers?.get?.(SERVER_VERSION_HEADER), null, { read: true });
    if (method.toUpperCase() !== "GET") {
      noteDataVersion(res.headers.get("X-Data-Version"));
      try {
        const { applyRestWrite, applyWriteManifest } = await import("./write-sync");
        const { decodeWriteManifest, WRITE_MANIFEST_HEADER } = await import("@shared/write-manifest");
        // The server describes what it changed in a header. Preferred over
        // anything we can infer from the URL: it names EVERY entity the write
        // touched (a payment moves the payment row and the liability balance)
        // and the domains to invalidate, so no call site has to declare them.
        const manifest = decodeWriteManifest(res.headers.get(WRITE_MANIFEST_HEADER));
        // The write's own token is also a view of the account: a domain it did
        // not write, or one that rose by more than this write, moved elsewhere.
        noteServerVersions(res.headers.get("X-Data-Version"), Array.isArray((manifest as any)?.domains) ? (manifest as any).domains : []);
        const handled = applyWriteManifest(manifest);
        if (handled) {
          noteManifestApplied();
        } else {
          // No manifest (an older server mid-deploy) — fall back to the URL
          // heuristic, which is exactly the behavior that shipped before.
          // Read the body from a CLONE: callers still need the original stream.
          let body: unknown = null;
          try { body = await res.clone().json(); } catch { /* not JSON — deletes often aren't */ }
          applyRestWrite(method, url, body);
        }
      } catch { /* cache sync must never fail a write */ }
    }
    return res;
  } catch (err: any) {
    if (err.name === 'AbortError') throw new Error('Request timed out. Please try again.');
    throw err;
  } finally {
    clearTimeout(timeout);
    // No answer (offline, timed out): unknown whether it was saved, so a
    // retry of the same submission must go out under the same key.
    submission?.settle(false);
    if (isWrite) writeSettled();
  }
}

type UnauthorizedBehavior = "returnNull" | "throw";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The URL a query key stands for.
 *
 * Keys follow shared/query-keys.ts: [endpoint, mode, ...selectedIds, ...extra].
 * A "selected" key carries its own profile ids, so a fetch for it must ask the
 * server for exactly those ids — not for whatever the toolbar happens to have
 * selected at that moment, and not for the bare endpoint (which lists the whole
 * household). The dashboard seeds one cache slot per profile scope
 * (scope-prefetch) with no query function of its own, so any refetch of Bob's
 * slot that went through the default query function hit the bare endpoint and
 * filled Bob's view with everyone's rows until the slot went stale. Deriving
 * the URL from the key makes a slot's data a pure function of its key again.
 *
 * Ids are recognised against the cached profile list (ids are opaque strings)
 * with a UUID shape as the fallback before that list exists; the trailing
 * free-form discriminators ("hero", "trends", a month) are never ids.
 */
export function urlForQueryKey(queryKey: readonly unknown[]): string {
  const base = String(queryKey[0]);
  if (queryKey.length < 2 || queryKey[1] !== "selected" || base.includes("?")) return base;
  let known: Set<string> | null = null;
  try {
    const all = queryClient.getQueryData<Array<{ id: string }>>(["/api/profiles"]);
    if (Array.isArray(all) && all.length > 0) known = new Set(all.map((p) => p?.id).filter((id): id is string => typeof id === "string"));
  } catch { /* client not ready */ }
  const ids: string[] = [];
  for (let i = 2; i < queryKey.length; i++) {
    const seg = queryKey[i];
    if (typeof seg !== "string") break;
    if (!(known?.has(seg) || UUID_RE.test(seg))) break;
    ids.push(seg);
  }
  return ids.length > 0 ? `${base}?profileIds=${ids.map(encodeURIComponent).join(",")}` : base;
}

export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey, signal }) => {
    // Build URL from queryKey — first element is the path, rest are ignored (used for cache segmentation)
    const url = urlForQueryKey(queryKey);
    // IDLE-FREEZE FIX: enforce a hard timeout on every query so a stuck refetch
    // after the tab regains focus can't hang the UI. React Query passes its own
    // AbortSignal too; we combine both so either path cancels the request.
    const ctrl = new AbortController();
    // Document fetches can carry large base64 file_data — use the longer doc timeout for those.
    const queryTimeoutMs = url.includes('/api/documents/') ? DOC_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => ctrl.abort(), queryTimeoutMs);
    if (signal) {
      signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    // The server is failing in a burst: do not add to its load (lib/read-breaker.ts).
    if (!readAllowed()) {
      clearTimeout(timer);
      throw new Error("503: Paused while the server recovers");
    }
    let res: Response;
    try {
      res = await window.fetch(`${API_BASE}${url}`, {
        headers: { "X-Timezone": BROWSER_TIMEZONE, ...activeProfileHeader(), ...dataVersionHeader() },
        signal: ctrl.signal,
      });
    } catch (e) {
      // A timeout or a dropped connection is a failure; a read cancelled by
      // React Query (the page moved on) is not.
      if (!signal?.aborted) recordRead(false);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    // An AI route with no provider answers 503 by design (x-ai-unavailable): not a failing server.
    recordRead(!(isServerFailure(res.status) && res.headers?.get?.("x-ai-unavailable") !== "1"));

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      // Bug #14/#41: a 401 here means the auth interceptor's refresh attempt
      // also failed (or this query bypassed it). Notify the app so the
      // AuthProvider can clear React state and the UI can redirect to /auth
      // instead of staying stuck rendering with null/empty data.
      try {
        window.dispatchEvent(new CustomEvent("portol:auth-cleared", {
          detail: { reason: "query-401", url },
        }));
      } catch { /* ignore */ }
      // Rule 10: a failed request is not an empty account. Resolving `null`
      // here REPLACED the cached list as a successful answer, so a 401 during
      // a token refresh rendered "No assets yet" over records that were never
      // touched. When this slot already holds data, fail the query instead:
      // React Query keeps the last good data on error.
      if (queryClient.getQueryData(queryKey) !== undefined) {
        syncLog("fetch-failure", "401 kept last good data", { url });
        throw new Error("401: Session expired");
      }
      return null;
    }

    await throwIfResNotOk(res);
    noteDataVersion(res.headers.get("X-Data-Version"));
    noteServerVersions(res.headers?.get?.(SERVER_VERSION_HEADER), null, { read: true });
    const payload = await res.json();
    // A response that predates a delete — already in flight when the row was
    // removed, or served from a server cache that had not been busted yet —
    // would otherwise put the deleted row back on screen. See write-sync.
    try {
      const { filterTombstoned } = await import("./write-sync");
      return filterTombstoned(payload);
    } catch {
      return payload;
    }
  };

/**
 * Helper for optimistic mutations — updates cache immediately, rolls back on error.
 * Usage: const mutation = useOptimisticMutation("/api/expenses", createExpenseFn);
 */
export function optimisticMutationConfig<T>(
  queryKey: string[],
  mutationFn: (data: T) => Promise<any>,
  addToCache: (old: any[], newItem: T) => any[]
) {
  return {
    mutationFn,
    onMutate: async (newData: T) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData(queryKey);
      queryClient.setQueryData(queryKey, (old: any) => {
        if (Array.isArray(old)) return addToCache(old, newData);
        return old;
      });
      return { previous };
    },
    onError: (_err: any, _data: T, context: any) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  };
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "returnNull" }),
      refetchInterval: false,
      /* IDLE-FREEZE FIX (2026-05-10) + SKELETON FIX (2026-05-19) + CHAT-SYNC TUNE (2026-05-22):
         The previous combination (refetchOnWindowFocus: true + long staleTime
         + ~25 active queries on the dashboard) caused the tab to lock up when
         the user returned after >2 min — every query refetched in parallel
         and the UI froze waiting for the storm to settle.

         The user's complaint "when I come back to the website, it's always
         loading in this skeleton" is from refetchOnMount + a cleared cache
         (full reload, not just tab switch). Combined with a refetch storm on
         focus, the UI shows skeletons even when nothing changed.

         Current strategy (see staleTime below):
         - refetchOnMount: true (not "always") → cached data renders instantly
           when navigating between pages; the background refetch fills in any
           data that was invalidated while the page was unmounted.
         - Cache is persisted to localStorage (see persistCache below) so a
           full reload restores instantly instead of showing skeletons.
         - networkMode: "always" → queries continue even on flaky network
           instead of leaving in-flight requests hanging forever. */
      /* SINGLE-RESUME-PATH FIX (2026-07-21, BUG mobile-skeleton-storm):
         refetchOnWindowFocus + refetchOnReconnect are DISABLED. Return-to-app
         has exactly one refresh path now — recoverWedgedQueries (below),
         invoked once per real resume from the visibilitychange/pageshow
         listeners. Previously focus refetch (every ~25 active dashboard
         queries at once) + reconnect refetch + KeepAlive + wedged-recovery all
         fired on the same resume, and on a cold serverless instance under
         high-data accounts that refetch storm produced wedged in-flight
         queries → skeletons that never terminated and the "taking too long"
         card. With these off, recovery only touches queries that are actually
         stuck (in-flight-since-before-freeze) or that failed while frozen
         (errored / dataless-idle active), matching the known-good baseline of
         ~2 API requests after a 16s return. Freshness stays invalidation-driven
         (600+ mutation call sites explicitly invalidate touched domains). */
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      // refetchOnMount: true means "if the cached data is stale at the time
      // the component mounts, refetch in the background while showing the
      // cached data immediately." Crucially this is what makes invalidated
      // queries actually refresh when the user navigates from /chat to
      // /trackers — without it, react-query marks the cache stale but never
      // refetches because the tracker page wasn't mounted when the invalidate
      // happened. With `false`, the user had to hit refresh manually.
      // Setting to `true` (not "always") avoids the skeleton storm: cached
      // data still renders instantly; the refetch happens silently in the
      // background and swaps in fresh data without a loading state.
      refetchOnMount: true,
      /* STALE-DATA-LEAK FIX (2026-05-30, BUG-20260530-global-placeholder-leak):
         the previous default of `keepPreviousData` carried the prior query's
         data forward when the queryKey changed. On filter-keyed queries
         (every dashboard, popup, hero tile, tracker, calendar widget) this
         meant a new profile briefly — or persistently, if the new result
         filtered down to nothing — displayed the previous profile's numbers.
         That produced the recurring "Lexi shows 2% of $2,650 from Everyone"
         and "00 on popup after swap" bugs. The fix was being applied one
         query at a time (~6 patched, dozens still leaking). Flipping the
         GLOBAL default to undefined fixes every screen at once. Any query
         that actually wants carry-over (pagination, calendar date scroll,
         long lists not keyed by profile filter) can opt back in explicitly
         with `placeholderData: keepPreviousData`. */
      placeholderData: undefined,
      // REFETCH-STACKING TUNE (2026-07-21): raised 60s → 3 min. Freshness in
      // this app is INVALIDATION-driven, not staleTime-driven: every mutation
      // path (cache-bus invalidateDomains, per-mutation invalidateQueries —
      // 600+ call sites) explicitly invalidates the domains it touched, and
      // invalidation ignores staleTime entirely. So a longer staleTime does
      // NOT delay post-write propagation. What it fixes: with 60s,
      // refetchOnMount + refetchOnWindowFocus re-ran queries that a mutation
      // had JUST refetched via invalidation ("refetch stacking") whenever the
      // user backgrounded/returned or navigated right after a write. 3 min
      // keeps window-focus recovery (iOS wake — see recoverWedgedQueries
      // below, which handles wedged fetches independently of staleTime) while
      // collapsing the redundant waves. Cross-device/co-owner writes now
      // surface within ≤3 min on focus instead of ≤60s — an accepted,
      // moderate trade; anything needing tighter freshness can set a
      // per-query staleTime override.
      staleTime: 180_000,
      gcTime: 60 * 60_000,               // Keep unused data for 60 min
      networkMode: "always",             // Don't hang on flaky network
      retry: (failureCount, error) => {
        if (error instanceof Error) {
          const msg = error.message;
          if (msg.includes("401") || msg.includes("403") || msg.includes("404")) return false;
          if (msg.includes("500") || msg.includes("502") || msg.includes("503")) return failureCount < 2;
          // Rate-limited or timed out (stuck-skeleton fix, 2026-07-16): both
          // are transient by definition — retry instead of freezing the
          // section in an error state the UI renders as eternal "loading".
          if (msg.includes("429") || msg.toLowerCase().includes("timed out")) return failureCount < 2;
        }
        return failureCount < 1;
      },
      // Back off meaningfully between retries (1s, 3s) so a 429 retry doesn't
      // instantly re-trip the limiter.
      retryDelay: (attempt) => Math.min(1_000 * 3 ** attempt, 10_000),
    },
    mutations: {
      retry: false,
      onSuccess: () => {
        // PERF (2026-05-24): the previous default invalidated EVERY `/api/*`
        // query after any mutation — a single expense write triggered
        // refetches of profiles, obligations, events, trackers, goals,
        // habits, journal, etc. That's the "app feels slow / over-fetches"
        // symptom. Marking them stale instead (refetchType "none") stopped the
        // refetch storm but replaced it with a slower one: with refetchOnMount,
        // every screen the user opened NEXT rendered its pre-write payload and
        // then refetched cold, for as long as it took to visit them all.
        //
        // The write manifest removes the need for either. When the server told
        // us what changed, the domains that changed have already been
        // invalidated — precisely — by the time this runs. The blanket sweep
        // only makes the rest of the app slow for no freshness gain, so it is
        // skipped. A mutation that did NOT go through the manifest path (an old
        // server, a raw fetch) still gets the safety net.
        if (!manifestHandledRecently()) {
          queryClient.invalidateQueries({
            predicate: (q) => String(q.queryKey?.[0] || "").startsWith("/api/"),
            refetchType: "none",
          });
        }
      },
      onError: (error: Error) => {
        console.error("Mutation failed:", error.message);
      },
    },
  },
});

// Debug hook: expose the client for cache inspection in the browser console /
// automated probes. Opt-in via localStorage so production pages stay clean.
if (typeof window !== "undefined") {
  try {
    if (localStorage.getItem("portol_debug_qc") === "1") (window as any).__portolQueryClient = queryClient;
  } catch { /* storage unavailable */ }
}

/* ---------------------------------------------------------------------------
   Lightweight query cache persistence — mirrors what @tanstack/query-sync-storage-persister
   does, but without the extra dep. Survives full page reloads so the user
   doesn't see a skeleton flash when they come back to the website.

   Strategy:
   - On every successful query, we snapshot the cache to localStorage (throttled).
   - On boot, we hydrate the cache from localStorage BEFORE React mounts.
   - Entries older than MAX_AGE are skipped on hydrate (avoid stale-by-days).
   - Auth-sensitive keys are excluded so logout doesn't leak a stale session.
--------------------------------------------------------------------------- */
const STORAGE_KEY = "portol-query-cache-v1";
const MAX_AGE_MS = 24 * 60 * 60_000; // 24h — anything older is re-fetched

/* SECURITY (cross-account leak fix): the persisted snapshot is stamped with the
   id of the user who created it, and is ONLY ever restored for that same user.
   The owning user is derived from the LIVE session token in sessionStorage
   (the same source AuthProvider uses for its provisional user) — NOT from a
   long-lived localStorage value, so a stale "active user" key can never grant
   access to another user's cached data.

   Without this, the localStorage query cache (which survives tab close, token
   expiry, and crashes — i.e. every path that bypasses signOut's clear) could be
   hydrated into a different user's session, showing user A's profiles/finances
   to user B. */
function currentSessionUserId(): string | null {
  try {
    // PERF Phase 1.1/1.2: tokens now live primarily in localStorage (see
    // lib/auth.tsx readStoredSessionRaw — same read order used here to stay a
    // single source of truth), and an expired-but-refreshable token still
    // identifies the cache owner (allowExpired) so the persisted snapshot
    // survives the ~1h access-token lifetime instead of being purged on every
    // real app open.
    let raw: string | null = null;
    try { raw = localStorage.getItem("portol_session"); } catch { /* sandboxed */ }
    if (!raw) raw = sessionStorage.getItem("portol_session");
    return decodeSessionUserId(raw, undefined, /* allowExpired */ true);
  } catch {
    return null;
  }
}

/* CURATED PERSISTENCE (2026-07-17 perf): only the handful of keys that drive
   first-paint are persisted — the bootstrap payload plus the stats / enhanced /
   profiles it seeds. The old behavior serialized EVERY /api/* success entry on
   every cache event, which (a) wrote megabytes to localStorage on a hot path
   dozens of times per session and (b) tripped a 2.5MB all-or-nothing cap where a
   single heavy dashboard payload disabled ALL fast-restore. Curating to these
   keys keeps the snapshot tiny and the restore instant; the individual list
   pages re-fetch on mount as before. */
const ESSENTIAL_PERSIST_PREFIXES = [
  "/api/dashboard-bootstrap",
  "/api/stats",
  "/api/dashboard-enhanced",
  "/api/profiles",
  // [PERF 2026-07-31] The calendar timeline is the ONE dataset the calendar
  // tab paints from; excluding it made every calendar open a cold network
  // fetch behind a 12s "taking too long" guard. The payload is a bounded
  // ~52-day window (shared/calendar-window.ts), so it fits the entry budget.
  "/api/calendar/timeline",
];
export function isEssentialToPersist(queryKey: any): boolean {
  const first = String(queryKey?.[0] || "");
  if (first.includes("/auth") || first.includes("/session")) return false;
  return ESSENTIAL_PERSIST_PREFIXES.some((p) => first === p);
}

/**
 * A per-RECORD key under a persisted prefix: ["/api/profiles", id, "detail"],
 * […, id, "tree"], […, id, "valuation"], […, id, "ai-summary"] …
 *
 * These ride along in the snapshot because their head is "/api/profiles", but
 * nothing refreshes them after a restore: the bootstrap refetch re-seeds the
 * LISTS (bootstrapSeedEntries), never one record's page. Restored as fresh,
 * a profile's page kept the copy from before the reload for as long as the
 * tab lived — and the detail query only refetches a cache that is marked
 * invalidated, which a snapshot does not carry. (2026-11-24: an expense and a
 * nested asset added from chat showed in Finance and the Assets list, while
 * the asset's own Financials and Contained tabs said "No expenses logged" /
 * "No child assets yet" — and still did after a manual refresh.)
 *
 * So a restored record entry is the instant first paint and nothing more: it
 * keeps its real age and is marked invalidated, and its page refetches on
 * mount. Guard: tests/persisted-record-cache.test.ts.
 */
export function isRecordScopedPersistKey(queryKey: any): boolean {
  return Array.isArray(queryKey) && queryKey[0] === "/api/profiles" && queryKey.length > 1;
}

/**
 * The scope a bootstrap key was captured under:
 * ["/api/dashboard-bootstrap", mode, ...ids, month].
 */
function bootstrapScopeOf(key: unknown[]): { mode: string; ids: string[]; month: string } {
  const mode = String(key[1] ?? "everyone");
  const month = key.length > 2 ? String(key[key.length - 1]) : "";
  const ids = key.slice(2, Math.max(2, key.length - 1)).map(String);
  return { mode, ids, month };
}

/*
 * A WRITE THE SNAPSHOT MISSED (2026-11-24 QA: a run logged on Trackers and a
 * one-cent expense added in Finance showed at once, were GONE after the first
 * reload — even searched by exact description — and came back minutes later).
 *
 * The lists a tab shows (["/api/trackers", scope…], ["/api/expenses", scope…])
 * are not persisted themselves: on reload they are re-seeded from the persisted
 * BOOTSTRAP payload, as fresh. A write patches the live list and only MARKS the
 * bootstrap invalidated — it is refetched only where the dashboard observes it,
 * so on Trackers or Finance it keeps its pre-write rows. The snapshot saved
 * those pre-write rows without the invalidation, and on reload:
 *   - the list was seeded from them as FRESH, so its page did not refetch;
 *   - the bootstrap kept its real age, but within staleTime (3 min) of its
 *     last fetch the launch prefetch took it as fresh and did not refetch;
 * so the new row was missing until staleTime ran out ("back later").
 *
 * So the snapshot records the invalidation (`inv`), and a restored entry that
 * was invalidated — or the lists seeded from an invalidated bootstrap — is a
 * first paint only: it keeps its real age, is marked invalidated, and refetches
 * on mount (Rule 7). And because the list the user just wrote to is NEWER than
 * that bootstrap, it is saved beside it (`overlayKeysForStaleBootstrap`) and
 * restored in its place, so even the first paint shows the new row.
 * Guard: tests/persisted-write-reload.test.ts.
 */
function overlayKeysForStaleBootstrap(bootstrapKey: unknown[], bootstrapData: unknown): unknown[][] {
  const { mode, ids, month } = bootstrapScopeOf(bootstrapKey);
  return bootstrapSeedEntries(bootstrapData, mode, ids, month).map((e) => e.key);
}

// Per-entry / total localStorage budgets. A single oversize payload is dropped
// on its OWN (see snapshotCache) so it can never disable persistence of the
// other essential keys — the failure mode the old total-only cap created.
const MAX_ENTRY_BYTES = 800_000;   // ~0.8MB per curated entry
const MAX_TOTAL_BYTES = 2_500_000; // ~2.5MB total (localStorage quota margin)
// Above-the-fold rows kept per list domain when the FULL bootstrap payload
// exceeds MAX_ENTRY_BYTES. Enough to paint every tab's first screen; the full
// lists refetch in the background on mount. See projectBootstrapShell.
const SHELL_MAX_ROWS = 100;
// Lightweight, opt-in persistence instrumentation (?perfLog=1). Logs the
// bootstrap payload / persisted-shell byte sizes so the Phase 2 cliff frequency
// can be sized without noisy production logging or any PII.
function perfLogEnabled(): boolean {
  try {
    return typeof window !== "undefined" &&
      /(?:\?|&)perfLog=1\b/.test(window.location.search + window.location.hash);
  } catch { return false; }
}

export function snapshotCache(): void {
  try {
    // Never persist data for a user we can't positively identify from the live
    // session. If nobody is signed in (signed out / expired), drop any existing
    // blob so it can't be revived for the next account.
    const uid = currentSessionUserId();
    if (!uid) {
      try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      return;
    }
    const all = queryClient.getQueryCache().getAll();
    const candidates: Array<{ k: any; d: any; t: number; bytes: number; inv: boolean }> = [];
    const staleBootstraps: Array<{ k: unknown[]; d: unknown; t: number }> = [];
    const debug = perfLogEnabled();
    for (const q of all) {
      if (!q.state.data) continue;
      if (q.state.status !== "success") continue;
      if (!isEssentialToPersist(q.queryKey)) continue;
      let data: any = q.state.data;
      let bytes = 0;
      try { bytes = JSON.stringify(data).length; } catch { continue; }
      if (bytes > MAX_ENTRY_BYTES) {
        const isBootstrap = Array.isArray(q.queryKey) && q.queryKey[0] === "/api/dashboard-bootstrap";
        if (isBootstrap) {
          // PERSISTENCE CLIFF FIX (Phase 2): rather than silently dropping the
          // whole bootstrap — which regressed the instant dashboard for exactly
          // the heavy-data users who most need it — persist a bounded shell
          // projection (aggregates whole + first SHELL_MAX_ROWS rows per list).
          // The full payload refetches on mount and swaps in complete lists.
          const shell = projectBootstrapShell(data, SHELL_MAX_ROWS);
          let shellBytes = 0;
          try { shellBytes = JSON.stringify(shell).length; } catch { shellBytes = Number.MAX_SAFE_INTEGER; }
          if (debug) {
            // eslint-disable-next-line no-console
            console.log(`[perfLog] bootstrap over cap: full=${bytes}B shell=${shellBytes}B (cap ${MAX_ENTRY_BYTES}B)`);
          }
          if (shellBytes <= MAX_ENTRY_BYTES) {
            data = shell;
            bytes = shellBytes;
          } else {
            // Even the shell is too big — drop it, but keep collecting the rest.
            continue;
          }
        } else {
          // Drop this one heavy non-bootstrap payload but keep collecting the
          // rest — heavy data must not disable all useful fast-restore.
          continue;
        }
      }
      const inv = q.state.isInvalidated === true;
      candidates.push({ k: q.queryKey, d: data, t: q.state.dataUpdatedAt, bytes, inv });
      if (inv && Array.isArray(q.queryKey) && q.queryKey[0] === "/api/dashboard-bootstrap") {
        staleBootstraps.push({ k: q.queryKey as unknown[], d: q.state.data, t: q.state.dataUpdatedAt });
      }
    }
    // The lists a write patched after the bootstrap went stale: saved beside
    // it so the reload paints them, not the bootstrap's pre-write rows.
    if (staleBootstraps.length > 0) {
      const taken = new Set(candidates.map((c) => JSON.stringify(c.k)));
      for (const b of staleBootstraps) {
        for (const key of overlayKeysForStaleBootstrap(b.k, b.d)) {
          const tag = JSON.stringify(key);
          if (taken.has(tag)) continue;
          const q = queryClient.getQueryCache().find({ queryKey: key as any, exact: true });
          if (!q || q.state.status !== "success" || q.state.data === undefined) continue;
          if (q.state.dataUpdatedAt <= b.t) continue; // nothing newer than the bootstrap's copy
          let bytes = 0;
          try { bytes = JSON.stringify(q.state.data).length; } catch { continue; }
          if (bytes > MAX_ENTRY_BYTES) continue;
          taken.add(tag);
          candidates.push({ k: key, d: q.state.data, t: q.state.dataUpdatedAt, bytes, inv: true });
        }
      }
    }
    // Freshest first, then fill up to the total budget so the newest scope's
    // fast-restore data is preferred if we ever have to trim.
    candidates.sort((a, b) => b.t - a.t);
    const out: Array<{ k: any; d: any; t: number; inv?: true }> = [];
    let total = 0;
    for (const c of candidates) {
      if (total + c.bytes > MAX_TOTAL_BYTES) continue;
      total += c.bytes;
      out.push(c.inv ? { k: c.k, d: c.d, t: c.t, inv: true } : { k: c.k, d: c.d, t: c.t });
    }
    // Nothing curated is loaded yet (very early boot) — leave any existing blob
    // in place rather than wiping a good restore snapshot.
    if (out.length === 0) return;
    // Stamp the snapshot with the owning user id (see currentSessionUserId),
    // and the server version map this data was read under: a reload compares
    // the next map with it, so a write another device made in between is read
    // again instead of hiding behind the restored rows (persistedVersionsOf).
    const v = serverVersionsSnapshot();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(v ? { uid, v, entries: out } : { uid, entries: out }));
  } catch { /* localStorage may be unavailable (private browsing) */ }
}

// Serialize during idle time (never on the hot cache-event path). requestIdleCallback
// runs snapshotCache when the main thread is free; setTimeout is the fallback.
function idleSnapshot(): void {
  const w = window as any;
  if (typeof w.requestIdleCallback === "function") {
    w.requestIdleCallback(() => snapshotCache(), { timeout: 2000 });
  } else {
    setTimeout(snapshotCache, 0);
  }
}

// A-2: user-scoped UI state in localStorage that must not survive logout.
// These are NOT user-namespaced (unlike portol_profile_filter_v5:<uid>), so a
// different account signing in on the same browser would inherit them.
// Deliberately KEPT (device preferences / not user data): theme keys
// (portol.theme.mode / portol.theme.primary / portol.theme.accent in
// theme-provider.tsx).
const USER_SCOPED_LOCAL_KEYS = [
  "portol_doc_snooze_v1",        // dashboard: per-document expiring-doc snoozes (contains doc ids)
  "portol_dismissed_action_v2",  // dashboard: dismissed action-required items (contains item ids)
  "portol_dismissed_action_v1",  // legacy version of the above (dashboard only clears it on read)
  "portol_editor_links_sidebar", // editor: links-sidebar open/closed UI state
  "portol:lastError",            // ErrorBoundary crash payload (message/stack/url can embed user data)
];

// Bug #21: centralized full-cache clear for sign-out (or anywhere else we need
// to scrub user-scoped state). Wipes the in-memory React Query cache, the
// persisted localStorage snapshot, user-scoped UI state, and (lazily) the
// profile filter so the next user doesn't inherit anyone else's data.
export function clearAllClientCaches(): void {
  try {
    queryClient.clear();
  } catch { /* ignore */ }
  clearDataVersion();
  abandonInFlightWrites();
  void import("./write-sync").then((m) => m.clearAllTombstones()).catch(() => { /* ignore */ });
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch { /* private mode — ignore */ }
  // A-2: scrub user-scoped UI state that previously survived logout.
  for (const key of USER_SCOPED_LOCAL_KEYS) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }
  // Profile filter lives in client/src/lib/profileFilter.ts. We dynamically
  // import to avoid a circular dep between auth, profileFilter, and this file.
  try {
    void import("./profileFilter").then((m) => {
      try { m.clearProfileFilterForUser(); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
}

// Synchronous query-cache-only reset for an in-tab account switch. Wipes the
// in-memory React Query cache and the persisted snapshot, but deliberately does
// NOT touch the profile filter (which is already namespaced per-user) so the
// caller can immediately seed the new user's filter without a race.
export function resetQueryCacheForUserSwitch(): void {
  try { queryClient.clear(); } catch { /* ignore */ }
  clearDataVersion();
  abandonInFlightWrites();
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

/**
 * The version map saved with a snapshot (see snapshotCache). It is written
 * right after `uid`, so it is read from the head of the blob without parsing
 * the whole snapshot a second time. Undefined: the snapshot has none.
 */
export function persistedVersionsOf(raw: string): Record<string, unknown> | undefined {
  const m = /^\{"uid":"(?:[^"\\]|\\.)*","v":(\{[^{}]*\})/.exec(raw);
  if (!m) return undefined;
  try {
    const v = JSON.parse(m[1]);
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch { return undefined; }
}

export function hydrateQueryCache(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;

    // SECURITY: only restore the snapshot if it belongs to the user whose
    // session is live in this tab RIGHT NOW. Any mismatch — a different
    // account, a logged-out tab, or a legacy un-stamped (array) blob — is
    // treated as untrusted and purged so it can never bleed into another
    // account. (See cache-isolation.ts for the validated selection logic.)
    const sessionUid = currentSessionUserId();
    const { entries, purge } = selectHydratableEntries(raw, sessionUid, { maxAgeMs: MAX_AGE_MS });
    if (purge) {
      try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      return;
    }

    // [PERF 2026-07-31 "one refresh, not twenty"] Restored entries used to be
    // seeded with their persisted timestamp, so refetchOnMount saw every one
    // of them as stale and re-fired ~20 background requests on EVERY launch —
    // a fan-out that regularly landed on a cold serverless instance and kept
    // skeletons/"loading" tiles up past the 12s guard. Now only the bootstrap
    // entry keeps its old timestamp (making it the ONE query that refetches);
    // everything else is seeded fresh. When that single bootstrap refetch
    // lands, seedDashboardCaches overwrites all dependent keys with fresh
    // rows — so staleness is bounded by one round trip, not by the blob age.
    // What the restored data was read under: the first version map after this
    // reload names what another device changed meanwhile (lib/server-versions.ts).
    if (entries.length > 0) restoreServerVersions(persistedVersionsOf(raw) ?? null);
    const seededAt = Date.now();
    let bootstrapEntry: { k: any; d: any; t: number; inv?: boolean } | null = null;
    const markInvalidated = (key: unknown) =>
      void queryClient.getQueryCache().find({ queryKey: key as any, exact: true })?.invalidate();
    for (const entry of entries) {
      // Only seed if no fresh data exists
      const existing = queryClient.getQueryData(entry.k as any);
      if (existing !== undefined) continue;
      const isBootstrap = Array.isArray(entry.k) && entry.k[0] === "/api/dashboard-bootstrap";
      const recordScoped = isRecordScopedPersistKey(entry.k);
      // A first paint only, refetched on mount: one record's page (see
      // isRecordScopedPersistKey), anything a write had marked stale when it
      // was saved, and a list saved beside a stale bootstrap (see
      // overlayKeysForStaleBootstrap). Never trusted as current.
      const firstPaintOnly = recordScoped || entry.inv === true || !isEssentialToPersist(entry.k);
      queryClient.setQueryData(entry.k as any, entry.d, { updatedAt: isBootstrap || firstPaintOnly ? entry.t : seededAt });
      if (firstPaintOnly) markInvalidated(entry.k);
      if (isBootstrap) {
        bootstrapEntry = entry as { k: any; d: any; t: number; inv?: boolean };
      }
    }

    // PERF Phase 1 (extend instant-paint to every tab): the persisted bootstrap
    // blob already carries the mount-time datasets for ~24 dependent list slots
    // (tasks, expenses, obligations, habits, goals, journal, events, documents,
    // trackers, reminders, …). Re-run the SAME seeding the dashboard does at
    // runtime so those tabs paint cached rows BEFORE React mounts, instead of
    // skeletoning on every cold reload. This reuses bytes already in
    // localStorage — no extra persistence cost. The bootstrap key encodes the
    // scope it was captured under: ["/api/dashboard-bootstrap", mode, ...ids, month].
    if (bootstrapEntry) {
      const { mode, ids, month } = bootstrapScopeOf(bootstrapEntry.k as unknown[]);
      // A bootstrap a write had made stale carries pre-write rows: the lists
      // seeded from it paint, then refetch on mount (see the note above
      // overlayKeysForStaleBootstrap). A list saved beside it was restored
      // above and is not overwritten here.
      const staleBootstrap = bootstrapEntry.inv === true;
      // Seeded FRESH (see the block above): the stale bootstrap query is the
      // single designated refresher; its landing re-seeds every one of these
      // keys via seedDashboardCaches. Seeding them stale here re-created the
      // ~20-request launch fan-out this pass exists to remove. Only fill empty
      // slots (never clobber a fresher restore).
      for (const { key, data } of bootstrapSeedEntries(bootstrapEntry.d, mode, ids, month)) {
        if (queryClient.getQueryData(key as any) !== undefined) continue;
        queryClient.setQueryData(key as any, data, { updatedAt: staleBootstrap ? bootstrapEntry.t : seededAt });
        if (staleBootstrap) markInvalidated(key);
      }
    }
  } catch {
    // Corrupt cache — purge it rather than risk a partial/cross-user restore.
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
}

/* ---------------------------------------------------------------------------
   Wedged-query recovery (stuck-skeleton fix, 2026-07-16).

   Mobile Safari orphans in-flight fetches when it suspends a tab: the promise
   never resolves OR rejects, and the setTimeout driving our AbortController is
   frozen too, so the 60s abort never fires. On resume the query observer is
   still fetchStatus:"fetching", and React Query refuses to start a second
   fetch for a query it believes is already fetching — refetchOnWindowFocus,
   refetchOnReconnect, invalidateQueries, and pull-to-refresh ALL no-op.
   Result: whatever that query gates renders skeleton forever.

   The fix: on resume, CANCEL any query that has been in-flight since before
   the tab was hidden (cancel resolves the orphaned promise via the abort
   signal), then invalidate actively-observed /api/* queries so on-screen data
   refetches. Cached data stays rendered throughout — no skeleton wipe.
--------------------------------------------------------------------------- */
let hiddenAt = 0;

// Resume dedupe: visibilitychange, pageshow(persisted), and auth's own resume
// hook can all fire within the same instant when the app comes back to the
// foreground. Collapse them so recovery runs at most once per real resume —
// this is what makes return-to-app a SINGLE refresh path.
const RESUME_DEDUP_MS = 3_000;

/**
 * The only keys a resume is allowed to refetch purely because they went stale.
 *
 * Kept deliberately tiny and hard-coded rather than derived, because the size
 * of this set IS the safety property: five queries is a correction, twenty-five
 * is the skeleton storm this file spent a release fixing. These are the
 * account-wide aggregates — nothing can patch them in place, so a stale mark on
 * one is invisible until something refetches it. Mirrors AGGREGATE_KEYS in
 * client/src/lib/cache-bus.ts; if you add one there, add it here.
 */
const RESUME_REFETCH_KEYS = new Set([
  "/api/stats",
  "/api/dashboard-enhanced",
  "/api/dashboard-bootstrap",
  "/api/insights",
  "/api/ai-digest",
]);
let lastRecoverAt = 0;

/**
 * @param reason Why recovery is running:
 *  - "resume" (default): the app came back from a freeze — an in-flight fetch
 *    is very likely an ORPHAN whose promise will never settle, so cancelling
 *    and restarting it is the fix.
 *  - "deadline": a loading UI hit its patience deadline (StuckLoadingGuard).
 *    An in-flight fetch here is almost always a LEGITIMATELY SLOW request —
 *    cancelling it restarts the work from zero on a cold backend and turned
 *    "slow but finite" into an unbounded retry loop (2026-08-17 report: the
 *    Finance/Assets tabs could never finish loading). For "deadline" we leave
 *    in-flight fetches alone and only re-kick errored/dataless queries.
 */
export async function recoverWedgedQueries(reason: "resume" | "deadline" = "resume"): Promise<void> {
  const now = Date.now();
  if (now - lastRecoverAt < RESUME_DEDUP_MS) return;
  lastRecoverAt = now;
  try {
    const isApiQuery = (q: { queryKey?: readonly unknown[] }) =>
      String(q.queryKey?.[0] || "").startsWith("/api/");
    const all = queryClient.getQueryCache().getAll();
    const wedged = reason === "deadline" ? [] : all.filter((q) =>
      q.state.fetchStatus === "fetching" && isApiQuery(q),
    );
    // FROZEN-REJECTION FIX (2026-07-21): a fetch can also REJECT while the tab
    // is frozen (socket killed by the OS, an abort timer firing mid-freeze).
    // Such a query isn't "fetching" on resume — it sits in error state (or,
    // after a cancel-with-revert, back in pending/idle with no data). Focus
    // refetch fires ONCE at resume; if the rejection lands after that instant
    // (5G radio still waking up), nothing ever re-triggers the query and the
    // section's skeleton/guard sits forever. On resume we also invalidate
    // actively-observed /api queries that are errored or dataless-idle so they
    // get exactly one fresh attempt. Bounded: active observers only, /api only.
    const failedWhileAway = all.filter((q) =>
      isApiQuery(q) &&
      q.state.fetchStatus !== "fetching" &&
      q.isActive() &&
      (q.state.status === "error" ||
        (q.state.status === "pending" && q.state.data === undefined)),
    );
    // STALE-AGGREGATE REFETCH (2026-09 performance audit).
    //
    // "Nothing is stuck" is not the same as "nothing is out of date", and the
    // gap between those two was a real class of must-refresh bug. A cross-tab
    // write, a cron job, a background finance sync or a co-owner's change
    // MARKS the aggregate payloads stale (cache-bus AGGREGATE_KEYS use
    // refetchType:"none" on remote replay, precisely so five open tabs don't
    // all recompute the dashboard) — but with focus and reconnect refetch
    // disabled, nothing ever came back for them. The dashboard kept rendering
    // the pre-write numbers until the user navigated away and back, or hit
    // refresh. That is the "I had to refresh" report.
    //
    // So: on a REAL resume, refetch the stale aggregates and nothing else.
    // This deliberately does NOT re-enable blanket focus refetch — that is
    // what caused the 2026-07 skeleton storm, because it re-ran all ~25 active
    // dashboard queries at once on a cold serverless instance. This set is
    // capped at the five aggregate keys, they are active-observer-only, and
    // they already render cached data while refetching in the background, so
    // the user sees numbers correct themselves rather than a skeleton.
    const staleAggregates = all.filter((q) =>
      isApiQuery(q) &&
      q.isActive() &&
      q.state.fetchStatus !== "fetching" &&
      q.state.data !== undefined &&        // has something to render meanwhile
      q.isStale() &&
      RESUME_REFETCH_KEYS.has(String(q.queryKey?.[0] || "")),
    );

    // Nothing stuck and nothing stale — do NOT touch the cache. A blanket
    // invalidate here (the old behavior) fired a redundant refetch wave on
    // every tab return.
    if (wedged.length === 0 && failedWhileAway.length === 0 && staleAggregates.length === 0) return;

    if (wedged.length > 0) {
      // Cancel ONLY the orphaned in-flight queries — cancel resolves their frozen
      // promises via the abort signal so React Query will start fresh fetches.
      await queryClient.cancelQueries({
        predicate: (q) => q.state.fetchStatus === "fetching" && isApiQuery(q),
      });
    }
    // Refetch ONLY what we just unwedged or what failed while frozen (and only
    // if actively observed), so a stuck query recovers without triggering a
    // blanket /api sweep.
    const recoverKeys = [...wedged, ...failedWhileAway, ...staleAggregates].map((q) => q.queryKey);
    await queryClient.invalidateQueries({
      predicate: (q) => recoverKeys.some((k) => JSON.stringify(k) === JSON.stringify(q.queryKey)),
      refetchType: "active",
    });
  } catch { /* recovery is best-effort — never throw from a lifecycle handler */ }
}

// Persistence is driven by IDLE + lifecycle events, NOT by every cache event.
// A periodic idle tick captures fresh data mid-session; pagehide/visibility
// hidden flush synchronously before the tab is frozen or closed.
if (typeof window !== "undefined") {
  // Periodic idle snapshot — captures the latest curated data during a long
  // session without hooking the hot query-cache event stream.
  setInterval(idleSnapshot, 30_000);
  // Flush synchronously when the tab is being frozen/closed — these fire before
  // the browser can discard the page, so the snapshot must be synchronous.
  window.addEventListener("pagehide", () => { snapshotCache(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      snapshotCache();
    } else if (document.visibilityState === "visible") {
      // Only run recovery after a real absence (≥15s) — quick tab flips
      // shouldn't cancel healthy in-flight requests.
      if (hiddenAt && Date.now() - hiddenAt >= 15_000) void recoverWedgedQueries();
      hiddenAt = 0;
    }
  });
  // bfcache restore (iOS back/forward, app switcher): the page resumes with
  // whatever promise graveyard it was frozen with — same recovery applies.
  window.addEventListener("pageshow", (e: PageTransitionEvent) => {
    if (e.persisted) void recoverWedgedQueries();
  });
}
