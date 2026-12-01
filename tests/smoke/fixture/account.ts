/**
 * Shared smoke-account constants.
 *
 * ⚠️  This account is dedicated to the regression test suite. It is reset and
 * reseeded by `tests/smoke/fixture/reset.ts` and `seed.ts`. Never store real
 * user data here.
 *
 * Account provisioned 2026-05-28 via /api/auth/signup.
 */
// On the ISOLATED stack only (tests/isolated: the database address is this
// machine), a run may use one of that stack's own worker accounts instead, so
// several runs can work side by side without sharing data or a gate lock.
// Against any real project these variables are ignored: the account is always
// the dedicated smoke account.
const ON_LOCAL_STACK = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(process.env.SMOKE_SB_URL || "");
const WORKER = ON_LOCAL_STACK && /^[1-9]$/.test(process.env.ISOLATED_WORKER || "") ? process.env.ISOLATED_WORKER! : "";
export const SMOKE_EMAIL = WORKER ? `worker${WORKER}@isolated.test` : "portol-smoke@aol.com";
// Overridable so the password can be rotated without a code change (set
// SMOKE_PASSWORD in CI secrets); the literal remains only as the fallback for
// the dedicated, data-free smoke account.
export const SMOKE_PASSWORD = process.env.SMOKE_PASSWORD || "Smoke-Test-2026!";
/**
 * The test accounts this repository provisioned (each recorded as 'test' in
 * account_environments by migrations/20261201_test_data_environment.sql or
 * tests/isolated/up.sh). Only consulted while the server cannot yet answer
 * whether an account is a test account (tests/helpers/test-account.ts).
 */
export const BUILTIN_TEST_ACCOUNT_EMAILS: readonly string[] = [
  "portol-smoke@aol.com",
  "testfix2026@aol.com",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `worker${i}@isolated.test`),
];
export const SMOKE_USER_ID =WORKER ? `00000000-0000-4000-8000-00000000010${WORKER}` : "229685c4-8dcb-4349-8448-57fc38e6e3d2";

// API base — overridable so the same suite can hit local dev or production.
export const API_BASE = process.env.SMOKE_API_BASE || "https://portol.me/api";

// UI base — used by Playwright specs.
export const UI_BASE = process.env.SMOKE_UI_BASE || "https://portol.me";

// Supabase project — needed for direct auth.
// Overridable so the same fixtures drive the isolated stack (tests/isolated/up.sh).
export const SB_URL = process.env.SMOKE_SB_URL || "https://uvaniovwrezzzlzmizyg.supabase.co";
export // The anon key is public by design (it ships to every browser and is bound by
// RLS), but rotating the project JWT secret invalidates it — so allow the
// environment to override the checked-in default.
const SB_ANON = process.env.SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InV2YW5pb3Z3cmV6enpsem1penlnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQwNDA5MjgsImV4cCI6MjA4OTYxNjkyOH0.0tn5gFfpWN-k5jRUiFehB1cD0BO-DAWP7LQO_IGI1AQ";
