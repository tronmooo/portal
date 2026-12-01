// tests/helpers/test-account.ts — a test run writes only into a TEST account.
//
// Owner, 2026-12-01: "Every test account must be structurally isolated from
// real accounts, regardless of whether a request identifies itself as a
// test." The boundary is the account's own row in account_environments
// (server/account-environment.ts), not a header. Every harness that signs in
// asks the server which environment the signed-in account is
// (`GET /api/account/environment`) BEFORE it writes anything, and stops unless
// the answer is 'test'. A LIVE_EMAIL pointed at a real person's account
// therefore cannot write, whatever the script sends.
//
// Rollout: until the migration that creates account_environments is applied
// (it waits for the owner's approval) the server answers `recorded: false`, or
// — on a deployment from before this change — 404. Only then, and only for the
// built-in test accounts this repository provisioned (tests/smoke/fixture/
// account.ts), the run goes on; any other address stops.
//
// Guard: tests/test-data-structural-guard.test.ts fails if a script signs in
// without calling requireTestAccount (or signInTestAccount).
import { BUILTIN_TEST_ACCOUNT_EMAILS, API_BASE, SB_URL, SB_ANON } from "../smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./live-account";

export class NotATestAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotATestAccountError";
  }
}

const verified = new Map<string, Promise<void>>();

/**
 * Throw unless the account behind `token` is a TEST account. Call it right
 * after signing in, before the first write. Answers are remembered per token.
 */
export function requireTestAccount(token: string, opts: { apiBase: string; email: string }): Promise<void> {
  const key = `${opts.apiBase}|${token}`;
  let p = verified.get(key);
  if (!p) {
    p = checkTestAccount(token, opts);
    verified.set(key, p);
    p.catch(() => verified.delete(key));
  }
  return p;
}

async function checkTestAccount(token: string, opts: { apiBase: string; email: string }): Promise<void> {
  const email = String(opts.email || "").trim().toLowerCase();
  const builtin = BUILTIN_TEST_ACCOUNT_EMAILS.includes(email);
  const r = await fetch(`${opts.apiBase.replace(/\/$/, "")}/account/environment`, {
    headers: { Authorization: `Bearer ${token}`, "X-Portol-Test-Run": "1" },
  });
  const body: any = await r.json().catch(() => null);
  if (r.ok && body?.environment === "test") return;
  const notYet = r.status === 404 || (r.ok && body?.recorded === false);
  if (notYet && builtin) return;
  throw new NotATestAccountError(
    `Refusing to run against ${email || "this account"}: it is not a test account ` +
    `(GET /api/account/environment → ${r.status} ${JSON.stringify(body)?.slice(0, 120)}). ` +
    "A test run writes only into an account recorded as 'test' in account_environments.",
  );
}

const liveChecked = new Map<string, Promise<void>>();

/**
 * For a script that signs in through the app's SCREEN (a browser check): sign
 * the same account in through the API first and stop unless it is a test
 * account. Call it right before the password is typed. Once per account.
 */
export function requireLiveTestAccount(email: string = LIVE_EMAIL, password: string = LIVE_PASSWORD): Promise<void> {
  let p = liveChecked.get(email);
  if (!p) {
    p = signInTestAccount(email, password, { apiBase: API_BASE, sbUrl: SB_URL, sbAnon: SB_ANON }).then(() => undefined);
    liveChecked.set(email, p);
    p.catch(() => liveChecked.delete(email));
  }
  return p;
}

/** Sign in through Supabase auth and verify the account is a test account. */
export async function signInTestAccount(
  email: string,
  password: string,
  opts: { apiBase: string; sbUrl: string; sbAnon: string },
): Promise<{ token: string; userId: string }> {
  const { createClient } = await import("@supabase/supabase-js");
  const sb = createClient(opts.sbUrl, opts.sbAnon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error || !data.session) throw new Error(`sign-in failed for ${email}: ${error?.message || "no session"}`);
  await requireTestAccount(data.session.access_token, { apiBase: opts.apiBase, email });
  return { token: data.session.access_token, userId: data.session.user.id };
}
