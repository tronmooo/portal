// One device edits a record while another deletes it. Whatever order the two
// land in, the record stays deleted (an edit never brings it back), and an
// edit that reached a deleted record does not answer as if it saved.
import { scenario } from "../framework";

const KINDS = [
  { kind: "task", path: "/tasks", table: "tasks", make: (tag: string) => ({ title: `${tag} edit-vs-delete task` }), edit: { title: "renamed while deleted" } },
  { kind: "expense", path: "/expenses", table: "expenses", make: (tag: string, today: string) => ({ amount: 4.5, description: `${tag} edit-vs-delete expense`, category: "food", date: today }), edit: { description: "renamed while deleted" } },
  { kind: "event", path: "/events", table: "events", make: (tag: string, today: string) => ({ title: `${tag} edit-vs-delete event`, date: today, allDay: true }), edit: { title: "renamed while deleted" } },
  { kind: "note", path: "/notes", table: "artifacts", make: (tag: string) => ({ title: `${tag} edit-vs-delete note`, content: "x" }), edit: { title: "renamed while deleted" } },
];

scenario({
  id: "concurrency.edit-vs-delete",
  title: "An edit and a delete of one record at the same moment (and an edit after the delete): the record stays deleted, and the late edit is refused, never answered as saved",
  area: "Concurrency",
  covers: ["task.edit.api", "task.delete.api", "expense.edit.api", "expense.delete.api", "event.edit.api", "event.delete.api", "note.edit.api", "note.delete.api"],
  requires: ["action", "db"],
  run: async (ctx) => {
    for (const k of KINDS) {
      for (let round = 0; round < 3; round++) {
        const made = await ctx.api("POST", k.path, k.make(ctx.tag, ctx.today));
        const id = made.data?.id;
        ctx.check("action", !!id && made.status < 300, `${k.kind} #${round}: created`, `${made.status}`);
        if (!id) continue;
        ctx.cleanup(() => ctx.api("DELETE", `${k.path}/${id}`));
        const [patch, del] = await Promise.all([ctx.api("PATCH", `${k.path}/${id}`, k.edit), ctx.api("DELETE", `${k.path}/${id}`)]);
        ctx.check("action", del.status < 300, `${k.kind} #${round}: the delete is answered`, `${del.status}`);
        const after = await ctx.db.rows(k.table, `id=eq.${id}&deleted_at=is.null`);
        ctx.same("db", after.length, 0, `${k.kind} #${round}: it stays deleted whatever order they landed in (PATCH answered ${patch.status})`);
        // an edit sent once the delete has landed (a second device that had the record open)
        const late = await ctx.api("PATCH", `${k.path}/${id}`, k.edit);
        ctx.check("action", late.status >= 400, `${k.kind} #${round}: an edit of the deleted record is refused`, `${late.status} ${JSON.stringify(late.data).slice(0, 80)}`);
        ctx.same("db", (await ctx.db.rows(k.table, `id=eq.${id}&deleted_at=is.null`)).length, 0, `${k.kind} #${round}: and it does not come back`);
      }
    }
  },
});
