// shared/test-data.ts — what makes a row test data (Rule 27).
//
// STRUCTURE, never a name (owner mandate, 2026-12-01: "Test and production
// data must be distinguished using reliable structural metadata and enforced
// access boundaries, not naming conventions or string matching").
//
// Two layers, both structural:
//   1. A TEST ACCOUNT is a test environment as a whole (`test_accounts`; the
//      smoke account). The account boundary — `user_id` on every row and
//      query — keeps its rows out of every real account. Its own rows are
//      not flagged: the suites must read back what they write.
//   2. A test row that sits in a REAL account carries `is_test = true`
//      (migrations/20261201_test_data_structural_flag.sql flagged the 138
//      legacy QA / audit rows and recorded each in `test_data_quarantine`).
//      Every list read in server/supabase-storage.ts excludes it beside
//      `deleted_at` (`.eq("is_test", false)`), so the dashboard, Finance,
//      the household view, AI chat, MCP, search and the calendar all start
//      from the same rows and no screen filters again.
//
// There is no name pattern and no "show test data" toggle. A row called
// "QA Test Expense" in a real account is a real expense until it is flagged.
// tests/architecture-guards.test.ts fails on name-based detection anywhere
// in the app and on a storage read that skips the flag.

/** The column that marks a test row in a real account. */
export const TEST_FLAG_COLUMN = "is_test";

/** True when a record is FLAGGED as test data (`is_test` / `isTest`). Never reads a name. */
export function isTestEntity(row: { isTest?: boolean | null; is_test?: boolean | null } | null | undefined): boolean {
  return !!row && (row.isTest === true || row.is_test === true);
}

/** The rows a total may count: flagged test rows removed. Pure; same array when nothing is removed. */
export function excludeTestData<T extends { isTest?: boolean | null; is_test?: boolean | null }>(rows: readonly T[] | null | undefined): T[] {
  const list = (rows || []) as T[];
  return list.some(isTestEntity) ? list.filter((r) => !isTestEntity(r)) : list;
}
