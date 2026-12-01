// shared/domain/data-environment.ts — what makes data "test data".
//
// Owner, 2026-12-01: "Test and production data must be distinguished using
// reliable structural metadata and enforced access boundaries, not naming
// conventions or string matching."
//
// Test data is an ACCOUNT, or a row's `data_environment` column — never a name.
//   - An account is a test account when `account_environments` says so
//     (server/account-environment.ts). Inside ANY account, that account's own
//     records are its records: every screen, total, chat answer and graph
//     shows them.
//   - A row is test data when its `data_environment` column is 'test' (the
//     explicit per-row marker, set by migrations/20261201_test_data_environment.sql
//     on the legacy QA rows found in real accounts). The storage read layer
//     (server/storage-data-environment.ts) drops those rows from every read in
//     ONE place, so no consumer filters anything itself.
//   - A test harness marks its requests with TEST_RUN_HEADER; the server
//     refuses a marked write into an account that is not a test account
//     (TEST_RUN_REFUSED_CODE).
//
// Guard: tests/test-data-structural-guard.test.ts fails CI if a name-based
// classifier comes back or a file outside the storage layer filters on the
// column.

export type DataEnvironment = "production" | "test";

export const DATA_ENVIRONMENTS: readonly DataEnvironment[] = ["production", "test"];

/** The request header a test harness sends on every call it makes. */
export const TEST_RUN_HEADER = "X-Portol-Test-Run";

/** The answer to a test run's write into an account that is not a test account. */
export const TEST_RUN_REFUSED_CODE = "TEST_RUN_ON_PRODUCTION_ACCOUNT";

/** Parse a stored environment value. Anything that is not exactly 'test' is production. */
export function parseDataEnvironment(value: unknown): DataEnvironment {
  return String(value ?? "").trim().toLowerCase() === "test" ? "test" : "production";
}

/** True when a request carries the test-run marker (any non-empty value but "0"/"false"). */
export function isTestRunHeaderValue(value: unknown): boolean {
  const v = Array.isArray(value) ? value[0] : value;
  const s = String(v ?? "").trim().toLowerCase();
  return s !== "" && s !== "0" && s !== "false";
}

/** The column every person-record table carries (see the migration). */
export const DATA_ENVIRONMENT_COLUMN = "data_environment";

/**
 * The environment of a stored row: its explicit column, nothing else. A row
 * read before the column existed has none and is production.
 */
export function dataEnvironmentOf(row: Record<string, unknown> | null | undefined): DataEnvironment {
  return parseDataEnvironment(row ? row[DATA_ENVIRONMENT_COLUMN] : undefined);
}
