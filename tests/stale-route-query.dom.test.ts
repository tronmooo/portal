// @vitest-environment jsdom
//
// A route's query belongs to that route (client/src/lib/hash-location.ts).
//
// Integrity run, isolated stack, 2026-11-29: after the Liabilities list
// ("/linked?tab=liabilities") the Trackers page highlighted its own tab and
// drew the Liabilities list under it — the router had moved "?tab=liabilities"
// into location.search and every later navigation WITHOUT a query left it
// there, where the page read it.
//
// What is pinned:
//  - the router's navigate: no query in the target means no search string;
//  - a navigation that changes only the hash (hashNavigate, a typed address,
//    a link) drops the previous route's query — but never the query an
//    address arrived with, and never one that travelled WITH the navigation.
import { describe, it, expect, beforeEach } from "vitest";
import { appHashNavigate, staleSearchAfterHashChange } from "../client/src/lib/hash-location";

beforeEach(() => { window.history.replaceState(null, "", "/"); });

describe("the router's navigate", () => {
  it("moves a target's query to the search string — and a later target without one clears it", () => {
    appHashNavigate("/linked?tab=liabilities");
    expect(window.location.hash).toBe("#/linked");
    expect(window.location.search).toBe("?tab=liabilities");
    appHashNavigate("/trackers");
    expect(window.location.hash).toBe("#/trackers");
    // The stock hook left "?tab=liabilities" here.
    expect(window.location.search).toBe("");
  });

  it("a new query replaces the old one; replace does not add a history entry", () => {
    appHashNavigate("/linked?tab=liabilities");
    const n = window.history.length;
    appHashNavigate("/linked?tab=assets", { replace: true });
    expect(window.location.search).toBe("?tab=assets");
    expect(window.history.length).toBe(n);
  });

  it("tells the router it moved (a hashchange with both addresses)", () => {
    const seen: Array<{ oldURL: string; newURL: string; trusted: boolean }> = [];
    const on = (e: Event) => seen.push({ oldURL: (e as HashChangeEvent).oldURL, newURL: (e as HashChangeEvent).newURL, trusted: e.isTrusted });
    window.addEventListener("hashchange", on);
    appHashNavigate("/tasks");
    window.removeEventListener("hashchange", on);
    expect(seen).toHaveLength(1);
    expect(seen[0].newURL.endsWith("#/tasks")).toBe(true);
    // Its own announcement is not a "real" navigation: the guard below ignores it.
    expect(seen[0].trusted).toBe(false);
  });
});

describe("a hash-only navigation", () => {
  const o = "https://portol.me";
  it("leaves the previous route's query behind: it is stale", () => {
    expect(staleSearchAfterHashChange(`${o}/?tab=liabilities#/linked`, `${o}/?tab=liabilities#/trackers`)).toBe("?tab=liabilities");
    expect(staleSearchAfterHashChange(`${o}/?tab=liabilities#/linked`, `${o}/?tab=liabilities#/linked/x`)).toBe("?tab=liabilities");
  });
  it("a query that changed WITH the navigation is that route's own (Back to an entry the router made)", () => {
    expect(staleSearchAfterHashChange(`${o}/#/trackers`, `${o}/?tab=liabilities#/linked`)).toBeNull();
    expect(staleSearchAfterHashChange(`${o}/?tab=assets#/linked`, `${o}/?tab=liabilities#/linked2`)).toBeNull();
  });
  it("no query, or no move, is nothing to clean", () => {
    expect(staleSearchAfterHashChange(`${o}/#/a`, `${o}/#/b`)).toBeNull();
    expect(staleSearchAfterHashChange(`${o}/?x=1#/a`, `${o}/?x=1#/a`)).toBeNull();
  });
  it("the first hash of a page load keeps the query the address arrived with (a sign-in callback's code)", () => {
    expect(staleSearchAfterHashChange(`${o}/?code=abc`, `${o}/?code=abc#/`)).toBeNull();
    expect(staleSearchAfterHashChange(`${o}/?code=abc#`, `${o}/?code=abc#/dashboard`)).toBeNull();
  });
  it("an address that cannot be read is left alone", () => {
    expect(staleSearchAfterHashChange("", "nonsense")).toBeNull();
  });
});
