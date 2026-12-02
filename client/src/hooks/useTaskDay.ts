// The task list and its day, for every screen that shows a task figure — the
// Executive Tasks card and headline tile, the header chip, the Tasks page and
// the chat home (owner, 2026-12-02: "a single authoritative task calculation
// service shared by the dashboard, Tasks page, calendar, AI chat …").
//
// ONE list: the tasks in the app's profile scope, from ONE cache slot
// (["/api/tasks", mode, ...ids] — the server applies the same
// `passesProfileFilter` every list uses), with the closed migrated reminders
// left out (`liveTasks`). ONE day: shared/task-day `summarizeTaskDay` over that
// list, on a today that turns over at midnight (`useCurrentDay`). A screen
// picks which of the day's lists to draw; it never buckets a task itself.
// Every write to a task invalidates the "tasks" domain, which refetches this
// slot, so a tick, an edit, a reschedule or a delete anywhere moves every
// screen that reads it.

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Task } from "@shared/schema";
import { liveTasks, summarizeTaskDay, type TaskDay } from "@shared/task-day";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { profileScopeParam, useProfileScope } from "@/hooks/useProfileScope";
import { useCurrentDay } from "@/hooks/useCurrentDay";

/** The cache slot of the scoped task list (what every task screen reads). */
export function scopedTasksKey(mode: string, ids: readonly string[]): unknown[] {
  return ["/api/tasks", mode, ...ids];
}

export interface TaskDayState {
  /** The scoped, live task list; undefined while it loads. */
  tasks: Task[] | undefined;
  /** The day over that list; null while it loads. */
  day: TaskDay<Task> | null;
  today: string;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  refetch: () => void;
}

/**
 * `doneNow` names tasks a screen has just completed and is waiting on: they
 * count as done today at once (the dashboard's leaving rows), through the
 * SAME classification — never a second sum.
 */
export function useTaskDay(opts: { enabled?: boolean; doneNow?: ReadonlySet<string> } = {}): TaskDayState {
  const { mode, selectedIds: ids } = useProfileScope();
  const today = useCurrentDay(BROWSER_TIMEZONE, () => invalidateDomain("tasks"));
  const q = useQuery<Task[]>({
    queryKey: scopedTasksKey(mode, ids),
    queryFn: () => apiRequest("GET", `/api/tasks${profileScopeParam({ mode, selectedIds: ids })}`).then((r) => r.json()),
    enabled: opts.enabled ?? true,
    staleTime: 30_000,
  });
  const tasks = useMemo(() => (Array.isArray(q.data) ? liveTasks(q.data, today) : undefined), [q.data, today]);
  const doneNow = opts.doneNow;
  const day = useMemo(() => {
    if (!tasks) return null;
    const now = new Date().toISOString();
    const shown = doneNow && doneNow.size
      ? tasks.map((t) => (doneNow.has(t.id) && t.status !== "done" ? ({ ...t, status: "done", completedAt: now } as Task) : t))
      : tasks;
    return summarizeTaskDay(shown, today, BROWSER_TIMEZONE);
  }, [tasks, today, doneNow]);
  return { tasks, day, today, isPending: q.isPending, isFetching: q.isFetching, isError: q.isError, refetch: () => { void q.refetch(); } };
}
