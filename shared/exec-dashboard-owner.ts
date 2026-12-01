// shared/exec-dashboard-owner.ts — whose Executive dashboard is on screen.
//
// Owner, 2026-12-01: "Each profile should have its own independently
// customizable dashboard. When I switch the profile filter to someone else,
// the dashboard should automatically load their saved presets — widgets,
// layout, card order, visibility, and display preferences — not just filter
// the data … customizing one profile must never overwrite another profile's
// settings."
//
// One preference row per OWNER (Rule 6: one row, written whole by Save):
//   - the account holder: `exec_card_prefs` (the row every account already
//     has, so nobody's existing layout moves);
//   - another profile: `exec_card_prefs:profile:<profileId>`.
// The owner is read from the profile scope: exactly ONE selected profile that
// is not the account holder's own Self is that profile's dashboard; Everyone,
// your own Self, or several people at once is yours. A profile with no row
// yet starts from the default layout — never from yours. While the Self
// profile is not known yet a single selection is `unknown`, and the tab waits
// rather than draw one person's layout over another's.
//
// Pure. Pinned by tests/exec-dashboard-owner.test.ts.

export const EXEC_CARD_PREFS_KEY = "exec_card_prefs";
export const EXEC_PROFILE_PREFS_PREFIX = "exec_card_prefs:profile:";

export type DashboardOwner =
  | { kind: "self" }
  | { kind: "profile"; profileId: string }
  /** One profile is selected and we do not know yet whether it is Self. */
  | { kind: "unknown"; profileId: string };

/**
 * @param selfId the account holder's Self profile id; `undefined` while the
 *   profile list is still loading, `null` once loaded with none.
 */
export function dashboardOwnerFor(mode: string, ids: readonly string[], selfId: string | null | undefined): DashboardOwner {
  const picked = Array.from(new Set((ids || []).map(String).filter(Boolean)));
  if (mode !== "selected" || picked.length !== 1) return { kind: "self" };
  const id = picked[0];
  if (selfId === undefined) return { kind: "unknown", profileId: id };
  if (selfId !== null && id === String(selfId)) return { kind: "self" };
  return { kind: "profile", profileId: id };
}

/**
 * The preference row that holds an owner's dashboards for a tab whose own row
 * is `base` (`exec_card_prefs`, `wellness_card_prefs`): the base row for the
 * account holder, `<base>:profile:<id>` for anyone else; null while unknown.
 */
export function prefsKeyForOwner(base: string, owner: DashboardOwner): string | null {
  if (owner.kind === "self") return base;
  if (owner.kind === "profile") return `${base}:profile:${owner.profileId}`;
  return null;
}

/** The Executive tab's row for this owner. */
export function execPrefsKeyFor(owner: DashboardOwner): string | null {
  return prefsKeyForOwner(EXEC_CARD_PREFS_KEY, owner);
}

/** "your dashboard" / "Jane's dashboard" — who a Customize change will reach. */
export function dashboardOwnerLabel(owner: DashboardOwner, name?: string | null): string {
  if (owner.kind === "self") return "your dashboard";
  const n = String(name ?? "").trim();
  return n ? `${n}${/s$/i.test(n) ? "'" : "'s"} dashboard` : "this profile's dashboard";
}
