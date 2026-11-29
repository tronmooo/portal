// Which trackers a profile's "Link Existing" dialog may offer.
//
// A tracker belongs to ONE profile (PROFILE_EXCLUSIVE in
// server/supabase-storage.ts linkProfileTo answers 409 "tracker already
// belongs to another profile"). The dialog used to list every tracker not yet
// on this profile, so most of its Link buttons could only fail (integrity run
// ui-gaps-a.person-tracker-link, 2026-11-28). An action that does not apply is
// not on the screen (O4): only a tracker that belongs to nobody is offered.
export function linkableTrackers<T extends { id: string; linkedProfiles?: unknown }>(all: readonly T[], _profileId: string): T[] {
  return all.filter((t) => {
    const owners = Array.isArray(t.linkedProfiles) ? t.linkedProfiles.filter((x) => typeof x === "string") : [];
    return owners.length === 0;
  });
}
