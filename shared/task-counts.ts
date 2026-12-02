// ── Task counts ──────────────────────────────────────────────────────────────
// The day buckets as plain numbers, for the readers that want only counts
// (the chat home, the AI briefing facts, the header chip). There is NO rule
// here: every bucket is shared/task-day's `classifyTask`, the one task
// calculation every screen and the chat read (owner, 2026-12-02: "a single
// authoritative task calculation service"). Kept as a module so existing
// readers keep their names; a new reader may import shared/task-day directly.

import { classifyTask, isDoneTask, isDoneToday, summarizeTaskDay, taskDueDay, type DayTask } from "./task-day";

export { isDoneTask, isDoneToday };
export type CountableTask = DayTask;

export interface TaskDayCounts {
  /** Open, dated, due before today. */
  overdue: number;
  /** Open, due today. */
  dueToday: number;
  /** Open, due after today. */
  upcoming: number;
  /** Open with no due date. */
  undated: number;
  /** Completed on today's calendar day (in `timezone`). */
  doneToday: number;
  /** Completed, ever. */
  doneAll: number;
}

export interface TaskSummaryTiles {
  overdue: number | null;
  dueToday: number | null;
  upcoming: number | null;
  doneToday: number | null;
}

/**
 * A summary band from the SAME list the rows render from. `null` in every
 * tile while the list has not arrived (QA 2026-09-18 F-25: "0" tiles above a
 * list full of overdue rows).
 */
export function taskSummaryTiles(
  tasks: readonly CountableTask[] | null | undefined,
  todayISO: string,
  timezone?: string,
): TaskSummaryTiles {
  if (!Array.isArray(tasks)) return { overdue: null, dueToday: null, upcoming: null, doneToday: null };
  const c = countTasksByDay(tasks, todayISO, timezone);
  return { overdue: c.overdue, dueToday: c.dueToday, upcoming: c.upcoming, doneToday: c.doneToday };
}

export function countTasksByDay(tasks: readonly CountableTask[] | null | undefined, todayISO: string, timezone?: string): TaskDayCounts {
  const c = summarizeTaskDay(tasks, todayISO, timezone).counts;
  return { overdue: c.overdue, dueToday: c.leftToday, upcoming: c.upcoming, undated: c.undated, doneToday: c.doneToday, doneAll: c.doneAll };
}

export type OpenTaskBucket = "overdue" | "dueToday" | "upcoming" | "undated";

/** Which day bucket an OPEN task falls in (shared/task-day `classifyTask`). */
export function openTaskBucket(t: CountableTask, todayISO: string): OpenTaskBucket {
  const b = classifyTask({ ...t, status: "todo" }, todayISO);
  return b === "today" ? "dueToday" : (b as OpenTaskBucket);
}

/**
 * Open tasks due from today through `lastDayISO` ("This week"). Overdue and
 * undated tasks are not in it; a task due today is.
 */
export function countOpenDueWithin(tasks: readonly CountableTask[] | null | undefined, todayISO: string, lastDayISO: string): number {
  let n = 0;
  for (const t of tasks || []) {
    if (isDoneTask(t)) continue;
    const d = taskDueDay(t);
    if (d && d >= todayISO && d <= lastDayISO) n++;
  }
  return n;
}
