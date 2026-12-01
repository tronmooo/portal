// ─── What one tap on a habit does to the habit on screen ────────────────────
//
// Owner, 2026-12-01: "When I check off both occurrences of a twice-daily habit
// and then uncheck them, the completion status doesn't update correctly."
// Three screens (the Habits popup, the Habits page, the Executive dashboard)
// each wrote their own optimistic update, and they disagreed:
//   - the popup's un-check removed EVERY check-in of the day, so taking one of
//     two back read "0 of 2" until the refetch put one back;
//   - a check-in could be added past the day's target on screen;
//   - a tap on an occurrence still being saved (a temporary id) was dropped,
//     or sent as a delete of an id the server never had (a swallowed 404, and
//     the check-in stayed);
//   - the popup's completion ring counted "any check-in today" as done.
// One rule now, read by every screen (client/src/hooks/useHabitCheckin.ts):
// a check-in adds ONE occurrence up to the day's target; an un-check removes
// ONE — the one tapped, else the day's latest — and the counts, the ring and
// the streak follow from shared/habit-progress.ts.

import {
  habitDayProgress,
  habitDailyTarget,
  latestCheckinOn,
  type HabitProgressShape,
  type HabitOccurrenceCheckin,
} from "./habit-progress";

/** Ids the client gives a check-in that the server has not confirmed yet. */
const PENDING_ID = /^(tmp-|temp-|optimistic-|pending-)/;

export function isPendingCheckinId(id: unknown): boolean {
  return typeof id !== "string" || id === "" || PENDING_ID.test(id);
}

type HabitLike = HabitProgressShape & { id?: string; currentStreak?: number | null; checkins?: HabitOccurrenceCheckin[] | null };

/**
 * The habit after one check-in on `date`: one more occurrence, never past the
 * day's target (the server records nothing then either), and the streak moves
 * only when this check-in completes the day.
 */
export function optimisticCheckin<T extends HabitLike>(habit: T, date: string, now: Date = new Date()): T {
  const before = habitDayProgress(habit, date);
  if (before.completed >= habitDailyTarget(habit)) return habit;
  const checkin: HabitOccurrenceCheckin = { id: `pending-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`, date, timestamp: now.toISOString() };
  const next = { ...habit, checkins: [...(habit.checkins || []), checkin] } as T;
  const after = habitDayProgress(next, date);
  const streak = Number(habit.currentStreak || 0);
  return { ...next, currentStreak: !before.isComplete && after.isComplete ? streak + 1 : streak } as T;
}

/**
 * The habit after one un-check on `date`: exactly ONE check-in leaves — the
 * one named, when it is that day's, else the day's latest — and the streak
 * drops only when the day stops being complete.
 */
export function optimisticUncheck<T extends HabitLike>(habit: T, date: string, checkinId?: string | null): T {
  const dayCheckins = (habit.checkins || []).filter((c) => String(c?.date || "").slice(0, 10) === date);
  const named = checkinId ? dayCheckins.find((c) => c.id === checkinId) : undefined;
  const target = named ?? latestCheckinOn(habit, date);
  if (!target) return habit;
  const before = habitDayProgress(habit, date);
  let removed = false;
  const checkins = (habit.checkins || []).filter((c) => {
    if (!removed && c === target) { removed = true; return false; }
    return true;
  });
  const next = { ...habit, checkins } as T;
  const after = habitDayProgress(next, date);
  const streak = Number(habit.currentStreak || 0);
  return { ...next, currentStreak: before.isComplete && !after.isComplete ? Math.max(0, streak - 1) : streak } as T;
}

/**
 * Which check-in an un-check names to the server: a confirmed id, or null —
 * then the server removes that day's LATEST check-in. Taps run in order
 * (useHabitCheckin), so by the time an un-check of a check-in still being
 * saved is sent, that check-in has landed and is the day's latest.
 */
export function uncheckTarget(checkinId?: string | null): string | null {
  return checkinId && !isPendingCheckinId(checkinId) ? checkinId : null;
}
