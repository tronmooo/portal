// AI chat freshness after an edit, a delete and a restore made OUTSIDE chat
// (docs/autonomy/README.md, "Deep integrity audit", step 3). The record is
// changed through the API routes the screens use (the task's Restore is the
// Tasks screen's; Finance's Undo re-creates an expense instead, so the expense
// restore here is the API door only); chat is then asked about it and
// must quote the CURRENT values, never the old ones, and never a deleted record.
// Added by the 6-hourly audit run-20261130T1342Z.
import { scenario, must, type Ctx } from "../framework";
import * as O from "../oracle";

async function ask(ctx: Ctx, message: string): Promise<string> {
  const r = await ctx.api("POST", "/chat", { message, history: [] });
  if (!r.ok) throw new Error(`chat "${message.slice(0, 60)}": ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  const reply = String(r.data?.reply ?? "");
  ctx.step(`chat reply: ${reply.replace(/\s+/g, " ").slice(0, 220)}`);
  return reply;
}
const said = (reply: string, s: string) => reply.toLowerCase().includes(s.toLowerCase());
const saysNone = (reply: string) => /\bnone\b/i.test(reply) || /\b(no|not find|couldn.t find|don.t (see|have)|there (is|are) no)\b/i.test(reply);
const shown = (r: string) => r.replace(/\s+/g, " ").slice(0, 160);

scenario({
  id: "chat.fresh-after-edit-task",
  title: "A task edited, deleted and restored on its screen: chat quotes the new date, then knows it is gone, then sees it again",
  area: "AI Chat",
  chat: true,
  covers: ["task.edit.api", "task.delete.api", "task.restore.api"],
  requires: ["action", "db"],
  run: async (ctx) => {
    const word = `Quokka${ctx.tag.slice(-4)}`;
    const due0 = O.addDays(ctx.today, 9);
    const due1 = O.addDays(ctx.today, 23);
    const task = must(await ctx.api("POST", "/tasks", { title: `${ctx.tag} ${word} file warranty`, dueDate: due0 }), "create task");
    ctx.cleanup(() => ctx.api("DELETE", `/tasks/${task.id}`));
    const q = `Do I have an open task with "${word}" in its title? If yes, answer with its due date as YYYY-MM-DD and nothing else. If not, answer NONE.`;

    must(await ctx.api("PATCH", `/tasks/${task.id}`, { dueDate: due1 }), "move the due date");
    ctx.same("db", (await ctx.db.row("tasks", task.id))?.due_date, due1, "the row holds the new due date");
    let reply = await ask(ctx, q);
    ctx.check("action", said(reply, due1) && !said(reply, due0), `after the edit chat quotes ${due1}, not ${due0}`, shown(reply));

    must(await ctx.api("DELETE", `/tasks/${task.id}`), "delete");
    const del = await ctx.db.row("tasks", task.id);
    ctx.check("db", del === null || del.deleted_at != null, "the row is deleted or marked deleted");
    reply = await ask(ctx, q);
    ctx.check("action", saysNone(reply) && !said(reply, due1), "after the delete chat says there is no such task", shown(reply));

    const rest = await ctx.api("PATCH", `/tasks/${task.id}/restore`);
    ctx.check("action", rest.ok, "restore is accepted", `${rest.status}`);
    ctx.check("db", (await ctx.db.row("tasks", task.id))?.deleted_at == null, "the row is live again");
    reply = await ask(ctx, q);
    ctx.check("action", said(reply, due1), `after the restore chat quotes ${due1} again`, shown(reply));
  },
});

scenario({
  id: "chat.fresh-after-edit-expense",
  title: "An expense edited, deleted and restored (API): chat quotes the new amount, then knows it is gone, then sees it again",
  area: "AI Chat",
  chat: true,
  covers: ["expense.edit.api", "expense.delete.api", "expense.restore.api"],
  requires: ["action", "db"],
  run: async (ctx) => {
    const word = `Wombat${ctx.tag.slice(-4)}`;
    const exp = must(await ctx.api("POST", "/expenses", { description: `${ctx.tag} ${word} bike tune`, amount: 41.25, category: "transport", date: ctx.today }), "create expense");
    ctx.cleanup(() => ctx.api("DELETE", `/expenses/${exp.id}`));
    const q = `How much was my expense with "${word}" in its description? Answer with the dollar amount only, or NONE if there is no such expense.`;

    must(await ctx.api("PATCH", `/expenses/${exp.id}`, { amount: 67.8 }), "edit amount");
    ctx.check("db", Math.abs(Number((await ctx.db.row("expenses", exp.id))?.amount) - 67.8) < 0.005, "the row holds 67.80");
    let reply = await ask(ctx, q);
    ctx.check("action", /(?<![\d.])67\.80?\b/.test(reply) && !/41\.25/.test(reply), "after the edit chat quotes 67.80, not 41.25", shown(reply));

    must(await ctx.api("DELETE", `/expenses/${exp.id}`), "delete");
    const del = await ctx.db.row("expenses", exp.id);
    ctx.check("db", del === null || del.deleted_at != null, "the row is deleted or marked deleted");
    reply = await ask(ctx, q);
    ctx.check("action", saysNone(reply) && !/(?<![\d.])67\.80?\b/.test(reply), "after the delete chat says there is no such expense", shown(reply));

    const rest = await ctx.api("POST", `/expenses/${exp.id}/restore`);
    ctx.check("action", rest.ok, "restore is accepted", `${rest.status}`);
    ctx.check("db", (await ctx.db.row("expenses", exp.id))?.deleted_at == null, "the row is live again");
    reply = await ask(ctx, q);
    ctx.check("action", /(?<![\d.])67\.80?\b/.test(reply), "after the restore chat quotes 67.80 again", shown(reply));
  },
});
