// server/storage-data-environment.ts — the ONE test-data filter.
//
// Test data is an account (server/account-environment.ts) or a row whose
// `data_environment` column is 'test' (migrations/20261201_test_data_environment.sql)
// — never a name. This module is where the second is enforced: the storage
// layer's Supabase client is wrapped (server/supabase-storage.ts constructor)
// so that every READ of a table a person's records live in — a list, a
// single row, a count, an aggregate's source — leaves the 'test' rows out.
// Every consumer (dashboard, Finance, net-worth history, chat, AI modes, MCP,
// search, counts) reads through the storage layer, so they agree without any
// of them filtering. Writes are untouched.
//
// Before the migration is applied the column does not exist: the filter's
// request fails with a missing-column error, the query is sent again without
// the filter (every row is production then — nothing was ever marked), and
// that table is remembered as unmarked for a while so the next reads do not
// pay the retry (CLAUDE.md: a fallback for a missing optional column keeps the
// feature working).
//
// Guard: tests/test-data-structural-guard.test.ts (no file outside the storage
// layer filters on the column), tests/test-data-storage-filter.test.ts.

import type { SupabaseClient } from "@supabase/supabase-js";
import { DATA_ENVIRONMENT_COLUMN, dataEnvironmentOf } from "../shared/domain/data-environment";
import { isMissingColumnError } from "./optional-columns";

/** The tables whose rows carry the marker (the migration adds the column to each). */
export const DATA_ENVIRONMENT_TABLES: ReadonlySet<string> = new Set([
  "profiles", "expenses", "incomes", "tasks", "events", "trackers",
  "habits", "goals", "journal_entries", "documents", "artifacts",
]);

/** How long a table found without the column is read unfiltered before it is tried again. */
export const MISSING_COLUMN_RECHECK_MS = 5 * 60_000;
const missingSince = new Map<string, number>();

function columnKnownMissing(table: string): boolean {
  const at = missingSince.get(table);
  if (at === undefined) return false;
  if (Date.now() - at > MISSING_COLUMN_RECHECK_MS) { missingSince.delete(table); return false; }
  return true;
}

/** For tests: forget what was learned about missing columns. */
export function resetDataEnvironmentColumnState(): void {
  missingSince.clear();
}

function isMissingMarkerColumn(error: any): boolean {
  return isMissingColumnError(error) && String(error?.message || "").includes(DATA_ENVIRONMENT_COLUMN);
}

/** Drop rows that say they are test data from a query's answer (belt and braces over the SQL filter). */
function withoutTestRows(res: any): any {
  if (!res || res.error || res.data == null) return res;
  if (Array.isArray(res.data)) {
    if (!res.data.some((r: any) => dataEnvironmentOf(r) === "test")) return res;
    return { ...res, data: res.data.filter((r: any) => dataEnvironmentOf(r) !== "test") };
  }
  if (typeof res.data === "object" && dataEnvironmentOf(res.data) === "test") return { ...res, data: null };
  return res;
}

/**
 * Add the production-only condition to a read and make its answer survive a
 * database that does not have the column yet. `builder` is what
 * `from(table).select(...)` returned; it is changed in place and returned.
 */
function productionOnly(table: string, builder: any): any {
  if (!builder || typeof builder.then !== "function") return builder;
  const filtered = !columnKnownMissing(table) && typeof builder.neq === "function";
  if (filtered) builder.neq(DATA_ENVIRONMENT_COLUMN, "test");
  const run = builder.then;
  builder.then = function (onFulfilled?: (v: any) => any, onRejected?: (e: any) => any) {
    const first: Promise<any> = new Promise((resolve, reject) => run.call(builder, resolve, reject));
    const settled = first.then(async (res: any) => {
      if (filtered && res?.error && isMissingMarkerColumn(res.error)) {
        missingSince.set(table, Date.now());
        // postgrest-js re-sends the request on every `then`; take the
        // condition back out of the address and ask again.
        const url: URL | undefined = builder.url;
        if (url?.searchParams) {
          url.searchParams.delete(DATA_ENVIRONMENT_COLUMN);
          res = await new Promise((resolve, reject) => run.call(builder, resolve, reject));
        }
      }
      return withoutTestRows(res);
    });
    return settled.then(onFulfilled, onRejected);
  };
  return builder;
}

const wrapped = new WeakMap<object, SupabaseClient>();

/**
 * The storage layer's client: identical to `client`, except that a read of a
 * marked table never returns a 'test' row.
 */
export function productionRowsOnly(client: SupabaseClient): SupabaseClient {
  if (!client || typeof client !== "object") return client;
  const hit = wrapped.get(client);
  if (hit) return hit;
  const proxy = new Proxy(client as any, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== "from" || typeof value !== "function") return value;
      return (table: string, ...rest: any[]) => {
        const query = value.call(target, table, ...rest);
        if (!DATA_ENVIRONMENT_TABLES.has(String(table)) || !query || typeof query.select !== "function") return query;
        const select = query.select;
        query.select = (...args: any[]) => productionOnly(String(table), select.apply(query, args));
        return query;
      };
    },
  });
  wrapped.set(client, proxy);
  return proxy as SupabaseClient;
}
