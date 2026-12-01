// The chat's "Active Tasks" context line.
//
// 2026-12-01 (owner, production): the line held the 15 newest open tasks. The
// open weekly task "Pet my dog" was past the cut, and chat answered "I don't
// see a task called 'Pet my dog' in your data" without running a lookup.
// Every open title is listed now (bounded only by MAX), the dated ones first
// in date order, and the line says what it is NOT: a scoped list is not the
// account, and a cut list is not complete. The task tools search everything.

export const MAX_CONTEXT_TASKS = 150;

interface TaskRow { title?: string | null; status?: string | null; dueDate?: string | null }

export function activeTasksContextLine(tasks: TaskRow[], scoped: boolean): string {
  const open = tasks.filter((t) => String(t?.status || "").trim().toLowerCase() !== "done" && String(t?.title || "").trim());
  const ordered = [...open].sort((a, b) => {
    const da = a.dueDate ? String(a.dueDate).slice(0, 10) : "";
    const db = b.dueDate ? String(b.dueDate).slice(0, 10) : "";
    if (da && db) return da < db ? -1 : da > db ? 1 : 0;
    if (da) return -1;
    if (db) return 1;
    return 0;
  });
  const shown = ordered.slice(0, MAX_CONTEXT_TASKS);
  const items = shown.map((t) => `${String(t.title).slice(0, 100)}${t.dueDate ? ` (due: ${String(t.dueDate).slice(0, 10)})` : ""}`);
  const complete = shown.length === ordered.length && !scoped;
  const note = complete
    ? "complete list of open tasks"
    : `${shown.length < ordered.length ? `showing ${shown.length} of ${ordered.length}` : `${ordered.length}`}${scoped ? ", only the profiles selected in the app" : ""} — NOT the whole account: before saying a task does not exist, call complete_task / query_tasks, which search every task`;
  return `Active Tasks (${ordered.length}; ${note}): ${items.join("; ") || "none"}`;
}
