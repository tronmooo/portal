// ── "forProfile" on a task tool: who owns it, or what it is about? ──────────
//
// 2026-12-01 (owner, production): "Mark off that I did my Oil change — Honda"
// answered "Couldn't find an oil change task for the Honda — want me to create
// one?". The task "Oil change — Honda (every 5,000 miles or 6 months)" was on
// the Tasks page under My Tasks. The model passed forProfile:"Honda", which
// matched the Honda CR-V VEHICLE profile, and the task tools searched only the
// tasks filed under the car — none.
//
// A person or a pet named in forProfile is an owner: "Joe's run" never
// completes my run, so their name stays a hard filter. A thing (a car, a
// house, an account) names what the task is ABOUT; tasks about it are usually
// filed under the person who does them. Its name narrows the search first, and
// when nothing there matches, every task is searched.

import { isPersonLikeType } from "./scope";

/** Tasks to search, in order: the narrowed pool first, then (for a thing) all. */
export function taskPoolsForProfile<T extends { linkedProfiles?: string[] | null }>(
  tasks: T[],
  profile: { id: string; type?: string | null } | null | undefined,
): T[][] {
  if (!profile) return [tasks];
  const narrowed = tasks.filter((t) => (t.linkedProfiles || []).includes(profile.id));
  return isPersonLikeType(profile.type) ? [narrowed] : [narrowed, tasks];
}

/** True when a named profile is an owner (a hard filter), not a subject. */
export function profileIsOwnerFilter(profile: { type?: string | null } | null | undefined): boolean {
  return !!profile && isPersonLikeType(profile.type);
}
