// Deleting a task, from every screen that offers it (the Tasks board's row
// button and the task editor). Owner, 2026-12-02: "allow me to delete
// reoccurring task or any other task so it's totally removed". A repeating
// task is deleted WHOLE: the server removes every row of the routine — its
// done dates and its next one (`DELETE /api/tasks/:id?series=1`,
// routineSeriesIds) — and answers with the ids it removed, so Undo restores
// exactly those. The rows leave the screen on the tap; a failed delete puts
// them back (Rule 7), and Undo is offered for a few seconds (Rule 8's second
// step is the caller's: a confirm or a second tap).

import type { Task } from "@shared/schema";
import { isRoutine, routineSeriesIds } from "@shared/routine-completion";
import { apiRequest, queryClient } from "./queryClient";
import { invalidateDomain } from "./cache-bus";
import { showUndoToast } from "./undo-delete";

export interface DeleteTaskResult { deletedIds: string[] }

export async function deleteTaskEverywhere(
  task: Task,
  opts: { onError?: (err: Error) => void; onRestoreError?: (err: Error) => void } = {},
): Promise<DeleteTaskResult | null> {
  if (/^te?mp-/.test(String(task.id))) {
    opts.onError?.(new Error("This task is still being saved — try again in a second."));
    return null;
  }
  const whole = isRoutine(task);
  // What the screen holds of this routine leaves at once (the server's answer
  // names the exact rows it removed).
  const cached = (queryClient.getQueriesData<Task[]>({ queryKey: ["/api/tasks"] })
    .flatMap(([, d]) => (Array.isArray(d) ? d : [])) as Task[]);
  const shown = new Set(whole ? routineSeriesIds(task as any, cached as any) : [task.id]);
  await queryClient.cancelQueries({ queryKey: ["/api/tasks"] });
  const prev = queryClient.getQueriesData({ queryKey: ["/api/tasks"] });
  queryClient.setQueriesData<Task[]>({ queryKey: ["/api/tasks"] }, (old) =>
    Array.isArray(old) ? old.filter((t) => !shown.has(t.id)) : old);
  try {
    const res = await apiRequest("DELETE", `/api/tasks/${task.id}${whole ? "?series=1" : ""}`);
    const body = await res.json().catch(() => ({}));
    const deletedIds: string[] = Array.isArray(body?.deletedIds) && body.deletedIds.length ? body.deletedIds : [task.id];
    const many = deletedIds.length > 1;
    showUndoToast({
      title: `"${task.title}" deleted`,
      description: whole ? (many ? `The repeating task and all ${deletedIds.length} of its dates.` : "The repeating task and its schedule.") : undefined,
      onUndo: () => {
        void Promise.all(deletedIds.map((id) => apiRequest("PATCH", `/api/tasks/${id}/restore`)))
          .catch((e) => opts.onRestoreError?.(e as Error))
          .finally(() => invalidateDomain("tasks"));
      },
    });
    return { deletedIds };
  } catch (err) {
    for (const [key, data] of prev) queryClient.setQueryData(key, data);
    opts.onError?.(err as Error);
    return null;
  } finally {
    invalidateDomain("tasks");
  }
}
