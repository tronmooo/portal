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
