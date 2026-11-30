import type { Request, Response, NextFunction } from "express";

/**
 * S6: Origin-based CSRF protection for mutating endpoints.
 *
 * The app uses bearer-token auth (Authorization header, not cookies), which
 * already mitigates classic CSRF — a malicious cross-origin form can't read
 * tokens from localStorage and can't ride along on a cookie that doesn't
 * exist. This middleware is defense-in-depth in case we ever flip to cookie
 * auth or someone adds a third-party widget that does.
 *
 * Behavior: for any mutating method (POST/PATCH/PUT/DELETE) on /api/*, the
 * Origin (or Referer, for HTTP/1.0 clients) header must match one of the
 * known production hosts. Same-origin browser requests always send Origin.
 * Missing Origin AND missing Referer means it's either a server-side caller
 * (curl, CI) or a deeply broken client — those are allowed since they're
 * not vulnerable to CSRF.
 */
const ALLOWED_HOST_SUFFIXES = [
  "portol.me",
  "localhost",
  "127.0.0.1",
  "vercel.app", // preview deploys
];
export function csrfOriginCheck(req: Request, res: Response, next: NextFunction) {
  const m = req.method.toUpperCase();
  if (m !== "POST" && m !== "PATCH" && m !== "PUT" && m !== "DELETE") return next();
  // Public viewer + auth bootstrap routes are intentionally unauthenticated
  // and can be reached pre-auth from email links etc. Skip the check there.
  // This is mounted via app.use("/api", ...), so Express has already stripped
  // the mount prefix: req.path is "/auth/signup", not "/api/auth/signup". The
  // exemptions below used to test for the "/api/" form and so never matched —
  // a password reset opened from a webmail client (Referer: mail.google.com)
  // got a 403. Normalize so they hold under either mounting.
  const p = req.path.startsWith("/api/") ? req.path.slice(4) : req.path;
  if (
    p.startsWith("/auth/") ||
    p.startsWith("/public/") ||
    p.startsWith("/cron/") ||
    // The MCP endpoint is authenticated by a credential sent explicitly on
    // each request (no cookie, nothing a browser attaches on its own), and
    // browser-based MCP clients call it — and OAuth's public endpoints — from
    // their own origins.
    p === "/mcp" || p === "/oauth/token" || p === "/oauth/register" || p === "/oauth/revoke"
  ) return next();
  const origin = req.headers.origin || "";
  const referer = req.headers.referer || "";
  // No browser header at all — not a CSRF vector (no cookies, no auto-attached creds).
  if (!origin && !referer) return next();
  const source = origin || referer;
  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    const ok = ALLOWED_HOST_SUFFIXES.some((suf) => host === suf || host.endsWith(`.${suf}`));
    if (!ok) return res.status(403).json({ error: "Cross-origin request denied" });
  } catch {
    return res.status(403).json({ error: "Cross-origin request denied" });
  }
  return next();
}

/**
 * Shared security headers middleware — single source of truth for CSP and other security headers.
 * Used by both local dev server (index.ts) and Vercel entry (vercel-entry.ts).
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  // HSTS: only in production and only when the request is not localhost.
  // Setting HSTS in dev would force the browser to upgrade http://localhost to
  // https forever and break local dev.
  const host = (req.hostname || req.headers.host || "").toString().split(":")[0];
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (process.env.NODE_ENV === "production" && !isLocal) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  // Mirrors the document-route header in vercel.json so API and SPA responses agree.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.path === ARTIFACT_FRAME_PATH) {
    // The frame an HTML artifact runs in (Artifact rule AR2): its own policy,
    // embeddable by the app only. Mirrors the "/artifact-frame.html" rule in
    // vercel.json.
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', ARTIFACT_FRAME_CSP);
  } else {
    res.setHeader('Content-Security-Policy', contentSecurityPolicyFor(process.env.NODE_ENV));
  }
  // API responses are per-user and carry PII. Without an explicit directive a
  // browser (or a shared cache in front of us) may heuristically cache a GET,
  // so the next person at a shared machine could see the previous user's data
  // via the back button. Handlers that want revalidation (the document bytes
  // route sets its own ETag + `no-cache`) override this after the fact.
  if (req.path.startsWith('/api/') || req.baseUrl === '/api') {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}

/**
 * The policy for the running mode. Production is CONTENT_SECURITY_POLICY
 * verbatim. Development needs three things the production page never does,
 * and without them `npm run dev` rendered a BLANK page ("@vitejs/plugin-react
 * can't detect preamble" — the react-refresh preamble is an inline script):
 *   - 'unsafe-inline' scripts (the Vite/React refresh preamble),
 *   - plain-http/ws connections to localhost (Vite HMR, a local Supabase),
 *   - no upgrade-insecure-requests (it would rewrite those to https).
 */
export function contentSecurityPolicyFor(nodeEnv: string | undefined): string {
  if (nodeEnv === "production") return CONTENT_SECURITY_POLICY;
  return CONTENT_SECURITY_POLICY
    .replace("script-src 'self' 'unsafe-eval'", "script-src 'self' 'unsafe-eval' 'unsafe-inline'")
    .replace("connect-src 'self'", "connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*")
    .replace("; upgrade-insecure-requests", "");
}

/**
 * Canonical CSP — the SINGLE source of truth for the policy string.
 *
 * IMPORTANT: this exact string is duplicated verbatim in /vercel.json (the
 * document-route "headers" entry), because index.html is served statically by
 * Vercel and never passes through this Express middleware in production.
 * vercel.json is strict JSON and cannot carry comments, so if you change the
 * policy here you MUST copy the new string into vercel.json (and vice versa).
 * Keep the two literally identical.
 *
 * Policy notes:
 *   - script-src: NO 'unsafe-inline' — all inline scripts in index.html
 *     (service-worker unregister, theme bootstrap) have been externalized.
 *     'unsafe-eval' is KEPT deliberately: Univer (spreadsheet engine) uses
 *     new Function() for formula compilation, and the Capacitor
 *     dynamic-import shim evaluates code at runtime; both break without it.
 *   - style-src: 'unsafe-inline' is KEPT — React sets element style
 *     attributes inline and Tailwind arbitrary-value props generate inline
 *     styles, so nonce-ing/hashing styles is impractical. Accepted tradeoff:
 *     inline-style injection is far lower risk than inline-script injection.
 *   - object-src 'self' blob': the in-app document viewer embeds PDFs via
 *     <object>/<iframe> pointed at a same-origin blob: URL (created from the
 *     authenticated /api/documents/:id/file response). 'none' blocked every
 *     PDF preview ("This content is blocked"). We allow ONLY 'self' and blob:
 *     — NOT data: — so an injected <object data="data:text/html,…"> can't run.
 *   - frame-src 'self' blob': same rationale for the <iframe> PDF fallback and
 *     any same-origin blob preview. data: is deliberately excluded.
 *   - worker-src 'self' (+ child-src 'self' as the worker fallback for older
 *     browsers): the service worker is same-origin.
 *   - Google Fonts hosts remain in style-src/font-src even though
 *     Inter/JetBrains Mono are now self-hosted — harmless, and fontshare is
 *     still loaded remotely.
 */
/**
 * The page an HTML artifact runs in, inside a sandboxed iframe WITHOUT
 * allow-same-origin (client/public/artifact-frame.html). The app's policy
 * would block the artifact's inline scripts, so this page has its own: scripts
 * and styles inline, pictures and fonts, and NOTHING that leaves the frame —
 * no requests, no form posts, no nested frames — and only the app may embed it.
 * The one copy vercel.json carries must equal this (tests/finance-sync.test.ts).
 */
export const ARTIFACT_FRAME_PATH = "/artifact-frame.html";
export const ARTIFACT_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'; frame-ancestors 'self'";

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-eval' https://accounts.google.com https://apis.google.com https://challenges.cloudflare.com https://js.stripe.com; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://api.fontshare.com; " +
  "font-src 'self' data: https://fonts.gstatic.com https://api.fontshare.com; " +
  "img-src 'self' data: blob: https:; " +
  "connect-src 'self' https://*.supabase.co https://api.anthropic.com https://api.resend.com https://challenges.cloudflare.com wss://*.supabase.co https://api.stripe.com https://*.stripe.com; " +
  "frame-src 'self' blob: https://accounts.google.com https://challenges.cloudflare.com https://js.stripe.com https://*.stripe.com; " +
  "worker-src 'self'; " +
  "child-src 'self'; " +
  "object-src 'self' blob:; " +
  "frame-ancestors 'none'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "upgrade-insecure-requests";
