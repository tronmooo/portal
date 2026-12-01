// client/src/lib/net-worth-view.ts
//
// The ONE client-side derivation of the displayed balance sheet.
//
// Every Net Worth surface — the Hero KPI tile, the Net Worth popup, the
// Finance card — must call `netWorthView` and render nothing but what it
// returns. The invariant it enforces is simple and non-negotiable:
//
//     the headline total is the sum of the rows the user can see.
//
// QA report 2026-07-25: "KPI header: $1,398,804 / Net Worth pop-up:
// $1,398,954 — a $150 difference on the same screen." Two surfaces filtered
// rows differently. 2026-12-01: the smoke account's tile read $175,000 beside
// a popup and graph reading $0 — a client-side "test data" name filter again.
// No screen filters rows now: test data is an account or a row's
// data_environment, left out by the server's storage read layer, so what the
// snapshot holds IS the balance sheet.

import { balanceSheetFromSnapshot, type BalanceSheet } from "@shared/net-worth";

export type { BalanceSheet };

/**
 * Derive the balance sheet from a server `financeSnapshot`.
 *
 * @param snapshot  `enhanced.financeSnapshot`, or undefined while loading.
 * @param fallback  optional pre-resolve rows so a popup isn't blank on the
 *                  first tick. Only consulted when `snapshot` is absent —
 *                  never mixed with server rows.
 *
 * Returns all-zero totals when nothing has loaded. Callers MUST distinguish
 * that from a real $0 (see `isNetWorthLoaded`) and show a loading state, so a
 * placeholder is never mistaken for a final financial total.
 */
export function netWorthView(
  snapshot: any,
  fallback?: { assets: any[]; liabilities: any[] },
): BalanceSheet {
  if (snapshot) return balanceSheetFromSnapshot(snapshot);
  if (!fallback) return balanceSheetFromSnapshot(null);
  // Pre-resolve tick: run the fallback rows through the identical re-sum path
  // so the shape and the invariant hold either way.
  return balanceSheetFromSnapshot({ assetBreakdown: fallback.assets, liabilityBreakdown: fallback.liabilities });
}

/** True once the server snapshot has actually landed. */
export function isNetWorthLoaded(snapshot: any): boolean {
  return !!snapshot && (snapshot.assetBreakdown != null || snapshot.totalAssetValue != null);
}
