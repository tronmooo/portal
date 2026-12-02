// ── The task day: THE one calculation of what is left, done, late and coming ──
//
// Owner, 2026-12-02 (two screenshots): the dashboard's Tasks card read
// "4 Left · 0 Overdue · 2 Done" over rows dated Dec 10, 15 and 22, while the
// Tasks page read "2 of 2 done today", and a weekly chore was "Completed" on
// one screen and open on the other. Each screen had its own rule: the card
// counted every open task as "Left", the Tasks page counted a 7-day agenda,
// the Today / Upcoming / Activity sections compared a UTC date with the local
// day, the chart and the chat each bucketed on their own. "Stop patching
// individual screens."
//
// Every task figure — the dashboard card and its headline tile, the header
// chip, the Tasks page tiles and ring, the Executive sections, the Tasks chart,
// the chat home, the AI summary and every chat tool that answers about tasks —
// is read from THIS module. A screen chooses which list to show; it never
// decides which bucket a task is in. `tests/architecture-guards.test.ts`
// (AG6) fails on a task bucketing rule written anywhere else.
//
// The rules (owner's words):
//   Left today  — incomplete occurrences due today.
//   Done today  — occurrences completed today (the completion stamp read in
//                 the person's time zone).
//   Overdue     — incomplete occurrences whose due date has passed.
//   Upcoming    — incomplete occurrences due after today, shown separately.
//   Undated     — incomplete, no due date (counted apart; never "due today").
// A repeating task is one ROW PER OCCURRENCE (completing one makes the next,
// shared/recurrence), so each occurrence carries its own completion state:
// today's done occurrence is under Done today and the next one is under
// Upcoming with its own date — never one row standing for both.
// Progress ("N of M done today") is Done today ÷ (Done today + Left today).
// The list a screen passes is already in the profile scope it shows (the
// scoped tasks query, `useTaskDay`); this module never reads a scope.

import { localDayOf } from "./timezone";
import { isRetiredMigratedReminderTask } from "./legacy-reminder-tasks";

export interface DayTask {
  id?: string;
  title?: string | null;
  status?: string | null;
  dueDate?: string | null;
  /** Completion stamp when the row carries one; falls back to updatedAt. */
  completedAt?: string | null;
  updatedAt?: string | null;
  tags?: unknown[] | null;
}

export type TaskDayBucket = "overdue" | "today" | "upcoming" | "undated" | "doneToday" | "doneEarlier";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (v: unknown) => String(v ?? "").slice(0, 10);

export const isDoneTask = (t: DayTask | null | undefined): boolean => String(t?.status || "").trim().toLowerCase() === "done";

/** The person's calendar day a completed occurrence was done on, or null. */
export function taskCompletionDay(t: DayTask, timezone?: string): string | null {
  if (!isDoneTask(t)) return null;
  const stamp = t.completedAt || t.updatedAt || null;
  return stamp ? localDayOf(stamp, timezone) : null;
}

/** Completed on `todayISO` (the completion stamp read in `timezone`). */
export function isDoneToday(t: DayTask, todayISO: string, timezone?: string): boolean {
  return taskCompletionDay(t, timezone) === todayISO;
}

/** The day an open occurrence is due, or null when it has none. */
export function taskDueDay(t: DayTask): string | null {
  const d = dayOf(t?.dueDate);
  return DAY_RE.test(d) ? d : null;
}

/** Whole days from `todayISO` to the occurrence's due day (negative = late), or null. */
export function daysUntilDue(t: DayTask, todayISO: string): number | null {
  const d = taskDueDay(t);
  if (!d || !DAY_RE.test(todayISO)) return null;
  const ms = (s: string) => { const [y, m, dd] = s.split("-").map(Number); return Date.UTC(y, m - 1, dd); };
  return Math.round((ms(d) - ms(todayISO)) / 86_400_000);
}

/** THE classification of one task occurrence on `todayISO`. */
export function classifyTask(t: DayTask, todayISO: string, timezone?: string): TaskDayBucket {
  if (isDoneTask(t)) return isDoneToday(t, todayISO, timezone) ? "doneToday" : "doneEarlier";
  const d = taskDueDay(t);
  if (!d) return "undated";
  if (d < todayISO) return "overdue";
  if (d === todayISO) return "today";
  return "upcoming";
}

/**
 * The tasks a person can see at all: a migrated reminder whose series ended
 * is a closed chapter (shared/legacy-reminder-tasks). Every screen counts the
 * SAME list — the Tasks page dropped these and the dashboard did not.
 */
export function liveTasks<T extends DayTask>(tasks: readonly T[] | null | undefined, todayISO: string): T[] {
  return (tasks || []).filter((t) => t && !isRetiredMigratedReminderTask(t as any, todayISO));
}

export interface TaskDay<T extends DayTask = DayTask> {
  today: string;
  /** Incomplete, due today. */
  leftToday: T[];
  /** Incomplete, due before today — the oldest first. */
  overdue: T[];
  /** Completed today — the most recent first. */
  doneToday: T[];
  /** Incomplete, due after today — the soonest first. */
  upcoming: T[];
  /** Incomplete, no due date. */
  undated: T[];
  counts: { leftToday: number; overdue: number; doneToday: number; upcoming: number; undated: number; open: number; doneAll: number };
  /** "N of M done today": done today of (done today + left today). */
  progress: { done: number; total: number };
}

/** THE task day for a list (already in the screen's profile scope). */
export function summarizeTaskDay<T extends DayTask>(
  tasks: readonly T[] | null | undefined,
  todayISO: string,
  timezone?: string,
): TaskDay<T> {
  const day: TaskDay<T> = {
    today: todayISO,
    leftToday: [], overdue: [], doneToday: [], upcoming: [], undated: [],
    counts: { leftToday: 0, overdue: 0, doneToday: 0, upcoming: 0, undated: 0, open: 0, doneAll: 0 },
    progress: { done: 0, total: 0 },
  };
  for (const t of tasks || []) {
    if (!t) continue;
    switch (classifyTask(t, todayISO, timezone)) {
      case "today": day.leftToday.push(t); break;
      case "overdue": day.overdue.push(t); break;
      case "upcoming": day.upcoming.push(t); break;
      case "undated": day.undated.push(t); break;
      case "doneToday": day.doneToday.push(t); day.counts.doneAll++; break;
      case "doneEarlier": day.counts.doneAll++; break;
    }
  }
  const byDue = (a: T, b: T) => String(taskDueDay(a)).localeCompare(String(taskDueDay(b)))
    || String(a.title || "").localeCompare(String(b.title || ""));
  day.overdue.sort(byDue);
  day.upcoming.sort(byDue);
  day.leftToday.sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
  const doneAt = (t: T) => String(t.completedAt || t.updatedAt || "");
  day.doneToday.sort((a, b) => doneAt(b).localeCompare(doneAt(a)));
  day.counts.leftToday = day.leftToday.length;
  day.counts.overdue = day.overdue.length;
  day.counts.doneToday = day.doneToday.length;
  day.counts.upcoming = day.upcoming.length;
  day.counts.undated = day.undated.length;
  day.counts.open = day.leftToday.length + day.overdue.length + day.upcoming.length + day.undated.length;
  day.progress = { done: day.doneToday.length, total: day.doneToday.length + day.leftToday.length };
  return day;
}

/**
 * The task day as the chat states it — the same numbers the screens show
 * (Rule 1: text written about the dashboard is held to its counts).
 */
export function taskDayLine(day: TaskDay, scopeNote?: string): string {
  const names = (xs: DayTask[], n = 8) => xs.slice(0, n).map((t) => String(t.title || "Task").slice(0, 80)).join("; ");
  const parts = [
    `${day.counts.leftToday} left today${day.counts.leftToday ? ` (${names(day.leftToday)})` : ""}`,
    `${day.counts.doneToday} done today${day.counts.doneToday ? ` (${names(day.doneToday)})` : ""}`,
    `${day.counts.overdue} overdue${day.counts.overdue ? ` (${names(day.overdue)})` : ""}`,
    `${day.counts.upcoming} upcoming${day.counts.upcoming ? ` (next: ${day.upcoming.slice(0, 5).map((t) => `${String(t.title || "Task").slice(0, 60)} on ${taskDueDay(t)}`).join("; ")})` : ""}`,
    `${day.counts.undated} with no date`,
  ];
  return `Tasks today, ${day.today}${scopeNote ? ` (${scopeNote})` : ""}: ${parts.join(" · ")}. These are the numbers the dashboard and the Tasks page show — use them as they are.`;
}
