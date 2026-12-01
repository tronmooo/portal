// client/src/lib/test-data-query.ts
//
// The "show test data" preference (lib/showTestData.ts) as a REQUEST, not a
// client-side re-sum. The server leaves test-patterned rows (shared/test-data)
// out of every total, breakdown, net-worth series and change unless the
// request says `includeTestData=1` (server/net-worth-history BalanceSheetOptions).
// A screen that shows one of those figures asks with the preference, and the
// query key carries it, so flipping the switch refetches instead of showing a
// cached answer for the other choice.
//
// 2026-12-01: the hub tile summed the server's totals (which counted
// "Smoke House") while the Net Worth popup hid those rows client-side and
// re-summed — $175,000 on the tile, $0 in the popup over a graph at $175k.

/** `url` with `includeTestData=1` added when the preference is on. */
export function withTestDataParam(url: string, showTestData: boolean): string {
  if (!showTestData) return url;
  return `${url}${url.includes("?") ? "&" : "?"}includeTestData=1`;
}

/**
 * The query-key tail for the preference: nothing when off (so the bootstrap
 * seed and every existing key are unchanged), `"test"` when on (the key
 * Finance already used).
 */
export function testDataKeyPart(showTestData: boolean): string[] {
  return showTestData ? ["test"] : [];
}
