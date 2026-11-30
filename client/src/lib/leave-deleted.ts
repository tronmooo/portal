import { hashReplace } from "./hashNavigate";

/**
 * Where the person has been in the app, newest last: every in-app navigation
 * is a hashchange (the router is `useHashLocation`). Kept in memory only —
 * it is the path back after a delete, nothing more.
 */
const TRAIL_MAX = 30;
const trail: string[] = [];

function currentHashPath(): string {
  if (typeof window === "undefined") return "";
  return (window.location.hash || "").replace(/^#/, "") || "/";
}

function record(): void {
  const here = currentHashPath();
  if (!here || trail[trail.length - 1] === here) return;
  trail.push(here);
  if (trail.length > TRAIL_MAX) trail.splice(0, trail.length - TRAIL_MAX);
}

let installed = false;
/** Start remembering where the person goes. Idempotent; App calls it at start. */
export function installRouteTrail(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  record();
  window.addEventListener("hashchange", record);
}
installRouteTrail();

/** Test seam. */
export function __resetRouteTrail(entries: string[] = []): void {
  trail.splice(0, trail.length, ...entries);
}

function pathMentions(path: string, id: string): boolean {
  return path.split("?")[0].split("/").includes(id);
}

/**
 * Whether the person is still on the page of the record they deleted.
 *
 * A delete's answer can arrive after the person has already moved on (the
 * server answers after its cascade, not when the row goes). Redirecting then
 * pulled them off the screen they had opened: the record was gone, Finance
 * was opened, and the late "back to the Liabilities list" replaced it
 * (Integrity (isolated database), ui-money.bill, 2026-11-28). A delete only
 * leaves the record's own page; anywhere else it changes nothing.
 */
export function stillOnDeletedRecord(id: string, hash: string = typeof window !== "undefined" ? window.location.hash : ""): boolean {
  if (!id) return false;
  const path = hash.replace(/^#/, "").split("?")[0];
  return path.split("/").includes(id);
}

/**
 * Where a delete returns to: the last screen the person was on before the
 * record's own pages (the Assets tab, the Liabilities list, Finance, the
 * dashboard…), else `fallback`. Never a page of the deleted record.
 * (Owner, 2026-11-30: deleting a liability or an asset landed on the People
 * page — "it should bring you back to where you were".)
 */
export function returnPathAfterDelete(id: string, fallback: string): string {
  for (let i = trail.length - 1; i >= 0; i--) {
    const p = trail[i];
    if (!pathMentions(p, id)) return p;
  }
  return fallback;
}

/**
 * After deleting record `id`: if the person is still on its page, go back to
 * where they were (`returnPathAfterDelete`). The deleted page is REPLACED in
 * history, so Back does not open a record that no longer exists. Uses the
 * hash directly: the router's setLocation drops a `?tab=` (WA10).
 */
export function leaveDeletedRecord(id: string, fallback: string): void {
  if (!stillOnDeletedRecord(id)) return;
  hashReplace(returnPathAfterDelete(id, fallback));
}
