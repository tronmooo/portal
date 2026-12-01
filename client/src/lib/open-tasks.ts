// One Tasks screen (owner, 2026-12-01: "Why is there two different versions
// here? There should only be one version"). The dashboard used to open its
// own Tasks popup — a second task manager with its own tabs, rows and
// completion — beside the Tasks page. Every Tasks tile, card row and "View all
// tasks" now opens THE Tasks page (`pages/tasks.tsx`), and a tap on one task
// lands on that task (`?highlight=task:<id>`, useRecordHighlight).
//
// Guard: tests/one-tasks-screen.test.ts (no screen renders a TasksPopup).

import { hashNavigate } from "@/lib/hashNavigate";

export const TASKS_PAGE_ROUTE = "/dashboard/tasks";

/** The Tasks page's address, landing on one task when an id is given. */
export function tasksPageHref(taskId?: string | null): string {
  const id = String(taskId || "").trim();
  return id ? `${TASKS_PAGE_ROUTE}?highlight=task:${encodeURIComponent(id)}` : TASKS_PAGE_ROUTE;
}

/** Open the one Tasks screen (navigation only — writes nothing, Rule 3). */
export function openTasksPage(taskId?: string | null): void {
  hashNavigate(tasksPageHref(taskId));
}
