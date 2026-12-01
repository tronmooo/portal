// server/account-environment.ts — which accounts are TEST accounts.
//
// Test data is an account, or a row's data_environment — never a name
// (shared/domain/data-environment.ts). The account half lives in the table
// `account_environments` (migrations/20261201_test_data_environment.sql): a
// row with environment 'test' makes that account a test account; no row means
// production. It is THE boundary between test and real accounts (owner,
// 2026-12-01: "Every test account must be structurally isolated from real
// accounts, regardless of whether a request identifies itself as a test"):
//
//  - Inside an account, its records are its records.
//  - Every surface that crosses accounts reads this flag, never a request
//    property: the shared AI mode library (server/ai-mode-library.ts: a test
//    account's modes are listed only to test accounts and its reports never
//    hide a real entry) and the doors that reach outside (an e-mail is not
//    sent, a live bank connection is not opened — `isTestAccount`).
//  - Test harnesses ask `GET /api/account/environment` right after signing in
//    and stop before any write unless it answers 'test'
//    (tests/helpers/test-account.ts).
//  - A request that SAYS it is a test run (`X-Portol-Test-Run`, sent by every
//    harness request) is additionally refused any write into a production
//    account: 403 TEST_RUN_ON_PRODUCTION_ACCOUNT. That header is a second
//    check, not the boundary.
//
// The answer is cached per instance for ACCOUNT_ENVIRONMENT_TTL_MS. While the
// table does not exist yet (the migration waits for the owner's approval) the
// lookup answers "unavailable": every account reads as production and the
// header check lets writes through, once logged per instance — the same
// release-order rule as any optional column. A lookup that FAILS otherwise
// refuses a marked write (503): a test run is never let into an account it
// could not check.
//
// Guards: tests/test-run-header-boundary.test.ts, tests/test-data-structural-guard.test.ts.

import type { Request, Response } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSharedSupabaseClient } from "./supabase-storage";
import { isMissingSchemaError } from "../shared/schema-expectations";
import {
  TEST_RUN_HEADER, TEST_RUN_REFUSED_CODE, isTestRunHeaderValue, parseDataEnvironment, type DataEnvironment,
} from "../shared/domain/data-environment";

export const ACCOUNT_ENVIRONMENT_TTL_MS = 60_000;
export type AccountEnvironment = DataEnvironment | "unavailable";

const cache = new Map<string, { value: AccountEnvironment; at: number }>();
let warnedUnavailable = false;

/** For tests: forget every cached answer. */
export function resetAccountEnvironmentCache(): void {
  cache.clear();
  warnedUnavailable = false;
}

function serviceClient(): SupabaseClient | null {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return getSharedSupabaseClient(url, key);
}

/**
 * The environment of an account: 'test' when account_environments says so,
 * 'production' otherwise, 'unavailable' while the table does not exist.
 * Throws when the lookup fails for any other reason.
 */
export async function accountEnvironmentOf(userId: string): Promise<AccountEnvironment> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < ACCOUNT_ENVIRONMENT_TTL_MS) return hit.value;
  const client = serviceClient();
  if (!client) return "unavailable";
  const { data, error } = await client
    .from("account_environments").select("environment").eq("user_id", userId).maybeSingle();
  let value: AccountEnvironment;
  if (error) {
    if (!isMissingSchemaError(error)) throw new Error(`account environment lookup failed: ${error.message || error.code || "unknown"}`);
    value = "unavailable";
  } else {
    value = parseDataEnvironment((data as any)?.environment);
  }
  cache.set(userId, { value, at: Date.now() });
  return value;
}

/**
 * Is this a TEST account? For the doors that reach OUTSIDE the account (an
 * e-mail, a bank connection, the shared mode library): a test account gets
 * the sandbox or no-op answer there. Only a recorded 'test' row says yes; a
 * failed lookup answers no and is logged (the door then behaves as before).
 */
export async function isTestAccount(userId: string | undefined | null): Promise<boolean> {
  if (!userId) return false;
  try {
    return (await accountEnvironmentOf(userId)) === "test";
  } catch (e: any) {
    console.error("[account environment]", e?.message || e);
    return false;
  }
}

/** The account's environment on a cross-account surface ('unavailable' reads as production). */
export async function environmentForSharedSurface(userId: string): Promise<DataEnvironment> {
  return (await isTestAccount(userId)) ? "test" : "production";
}

/** Is this request a test run's write? (A read never changes an account.) */
export function isTestRunWrite(req: Pick<Request, "method" | "headers">): boolean {
  const method = String(req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return isTestRunHeaderValue(req.headers[TEST_RUN_HEADER.toLowerCase()]);
}

/**
 * The header check, for the auth middleware: true lets the request on; false
 * means the response was already sent (403 or 503).
 */
export async function enforceTestRunBoundary(req: Pick<Request, "method" | "headers" | "path">, res: Response, userId: string): Promise<boolean> {
  if (!isTestRunWrite(req)) return true;
  let env: AccountEnvironment;
  try {
    env = await accountEnvironmentOf(userId);
  } catch (e: any) {
    console.error("[test-run boundary]", e?.message || e);
    res.status(503).json({
      error: "This test run's write was refused: whether this is a test account could not be checked.",
      code: "TEST_RUN_ENVIRONMENT_UNVERIFIED",
    });
    return false;
  }
  if (env === "test") return true;
  if (env === "unavailable") {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      console.warn("[test-run boundary] account_environments is not in the database yet; test-run writes are not checked until the migration is applied");
    }
    return true;
  }
  res.status(403).json({
    error: "A test run may write only into a test account. This account is a production account.",
    code: TEST_RUN_REFUSED_CODE,
  });
  return false;
}
