// The app's hash router, with one rule the stock hook lacks: a route's query
// belongs to THAT route.
//
// WHY (integrity run, isolated stack, 2026-11-29: "Trackers lists the tracker
// made elsewhere" failed; it was not a sync failure). wouter's hash `navigate`
// moves a target's query out of the hash into `location.search`
// ("/linked?tab=liabilities" becomes "?tab=liabilities#/linked") — and a later
// navigation with NO query leaves that search string where it was. Pages that
// read their query from either place (the Trackers / Assets / Liabilities /
// Documents page reads `?tab=`) then saw the PREVIOUS route's query: after
// visiting Liabilities, opening Trackers highlighted the Trackers tab and drew
// the Liabilities list under it ("No liabilities yet"), with every tracker
// hidden. Two doors left the query behind:
//   - the router's own navigate (fixed here: no query means no search);
//   - anything that changes only the hash — `hashNavigate`, a typed address,
//     an `<a href="#/…">` (fixed by `installStaleRouteQueryGuard`).
// Guard: tests/stale-route-query.dom.test.ts; live: ui-records.tracker after
// the ui-money scenarios (tests/integrity).
import { useHashLocation } from "wouter/use-hash-location";

/** wouter's hash navigate, except that a target without a query CLEARS the search string. */
export function appHashNavigate(to: string, { state = null, replace = false }: { state?: unknown; replace?: boolean } = {}): void {
  const oldURL = window.location.href;
  const [hash, search] = String(to).replace(/^#?\/?/, "").split("?");
  const url = new URL(window.location.href);
  url.hash = `/${hash}`;
  url.search = search ?? "";
  const newURL = url.href;
  if (replace) window.history.replaceState(state, "", newURL);
  else window.history.pushState(state, "", newURL);
  const event = typeof HashChangeEvent !== "undefined"
    ? new HashChangeEvent("hashchange", { oldURL, newURL })
    : new Event("hashchange");
  window.dispatchEvent(event);
}

/** The hook handed to `<Router>`: wouter's location, this module's navigate. */
export const useAppHashLocation = (opts?: { ssrPath?: string }): [string, (to: string, options?: { state?: unknown; replace?: boolean }) => void] => [useHashLocation(opts)[0], appHashNavigate];

/**
 * The stale search string of a hash-only navigation, given where it came from
 * and where it landed — or null when nothing is stale. A hash that changed
 * while the search string stayed the same did not bring that query with it:
 * it is the previous route's. (Back to an entry the router made changes the
 * search string too, so its query is left alone.)
 */
export function staleSearchAfterHashChange(oldURL: string, newURL: string): string | null {
  try {
    const a = new URL(oldURL);
    const b = new URL(newURL);
    // From no route at all (the page's first hash, set at launch) nothing is
    // stale: that search string came with the address — a sign-in callback's
    // `?code=…` must still be there when it is read.
    if (!a.hash || a.hash === "#") return null;
    if (!b.search || b.search !== a.search || a.hash === b.hash) return null;
    return b.search;
  } catch { return null; }
}

/**
 * Drop a previous route's query when only the hash changed. Install ONCE,
 * before the app renders, so the router's own listeners already see the clean
 * address. Only real navigations are judged (`isTrusted`): the router's
 * navigate announces itself with an event of its own and has already set the
 * search string it wants.
 */
export function installStaleRouteQueryGuard(): () => void {
  const onHashChange = (e: Event) => {
    if (!e.isTrusted) return;
    const h = e as HashChangeEvent;
    if (!staleSearchAfterHashChange(h.oldURL || "", h.newURL || "")) return;
    try { window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.hash}`); } catch { /* an old browser keeps the query */ }
  };
  window.addEventListener("hashchange", onHashChange);
  return () => window.removeEventListener("hashchange", onHashChange);
}
