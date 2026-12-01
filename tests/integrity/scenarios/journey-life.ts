// A week of a person's life in the app, in a seeded random order, across eight
// kinds of record: tasks (dated, undated, for a family member), events,
// expenses, habits, journal entries, notes — created, edited, completed,
// reopened, deleted, restored, and refused. After EVERY step an independent
// model of what must exist is held against the database, the task counts,
// the Calendar, this month's spending, the family member's profile page, and
// the journal and note lists. At the end the same records are checked on
// screen (desktop mouse and phone touch) after a reload, and again after
// signing out and back in.
// Expected values come from this file's own bookkeeping, never from the app.
import { scenario, listOf, must, type Ctx } from "../framework";
import * as O from "../oracle";
import { LIVE_EMAIL, LIVE_PASSWORD } from "../../helpers/live-account";
import { requireLiveTestAccount } from "../../helpers/test-account";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Task = { id: string; title: string; due: string | null; done: boolean; deleted: boolean; forPerson: boolean };
type Ev = { id: string; title: string; date: string; deleted: boolean; forPerson: boolean };
type Exp = { id: string; amount: number; deleted: boolean; forPerson: boolean };
type Note = { id: string; title: string; deleted: boolean };

scenario({
  id: "journey.random-life",
  title: "A week of life changed in a random order across tasks, events, expenses, habits, journal and notes (create, edit, complete, reopen, delete, restore, refuse): after every step the rows, task counts, Calendar, spending, a family member's page and the lists equal an independent model; the screens agree after a reload and after signing out and in (desktop and phone)",
  area: "Journeys",
  browser: true,
  covers: [
    "task.create.api", "task.edit.api", "task.complete.api", "task.delete.api", "task.restore.api",
    "event.create.api", "event.edit.api", "event.delete.api",
    "expense.create.api", "expense.edit.api", "expense.delete.api",
    "habit.create.api", "habit.checkin.api", "journal.create.api",
    "note.create.api", "note.edit.api", "note.delete.api", "profile.create.api",
  ],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const from = O.addDays(ctx.today, -1), to = O.addDays(ctx.today, 40);
    const stats0 = must(await ctx.api("GET", "/stats"), "stats");
    const spend0 = must(await ctx.api("GET", "/dashboard-enhanced"), "dashboard").financeSnapshot?.totalMonthlySpend;
    if (typeof spend0 !== "number") throw new Error("financeSnapshot has no totalMonthlySpend");

    const person = must(await ctx.api("POST", "/profiles", { type: "person", name: `${ctx.tag} Sam` }), "person");
    ctx.cleanup(() => ctx.api("DELETE", `/profiles/${person.id}`));
    const tasks: Task[] = [], events: Ev[] = [], exps: Exp[] = [], notes: Note[] = [];
    const journal: string[] = [];
    let habit: { id: string; checkins: number } | null = null;
    let step = 0, label = "";
    const amount = () => ctx.int(2, 250) + ctx.int(0, 99) / 100;
    const futureDay = () => O.addDays(ctx.today, ctx.int(0, 30));
    const live = <T extends { deleted: boolean }>(xs: T[]) => xs.filter((x) => !x.deleted);
    const any = <T>(xs: T[]) => (xs.length ? xs[ctx.int(0, xs.length - 1)] : null);
    const link = (forPerson: boolean) => (forPerson ? { linkedProfiles: [person.id] } : {});

    // ── the operations ────────────────────────────────────────────────────
    const ops: Record<string, () => Promise<boolean>> = {
      async addTask() {
        const dated = ctx.rng() < 0.75, forPerson = ctx.rng() < 0.4;
        const tk: Task = { id: "", title: `${ctx.tag} task ${step}`, due: dated ? futureDay() : null, done: false, deleted: false, forPerson };
        const r = must(await ctx.api("POST", "/tasks", { title: tk.title, ...(tk.due ? { dueDate: tk.due } : {}), ...link(forPerson) }), "task");
        tk.id = r.id; tasks.push(tk); ctx.cleanup(() => ctx.api("DELETE", `/tasks/${tk.id}`));
        label = `add ${tk.due ? `task due ${tk.due}` : "undated task"}${forPerson ? " for Sam" : ""}`; return true;
      },
      async moveTask() {
        const tk = any(live(tasks).filter((x) => x.due && !x.done)); if (!tk) return false;
        const d = futureDay(); must(await ctx.api("PATCH", `/tasks/${tk.id}`, { dueDate: d }), "move task"); tk.due = d;
        label = `move a task to ${d}`; return true;
      },
      async completeTask() {
        const tk = any(live(tasks).filter((x) => !x.done)); if (!tk) return false;
        must(await ctx.api("PATCH", `/tasks/${tk.id}`, { status: "done" }), "complete"); tk.done = true;
        label = "complete a task"; return true;
      },
      async reopenTask() {
        const tk = any(live(tasks).filter((x) => x.done)); if (!tk) return false;
        must(await ctx.api("PATCH", `/tasks/${tk.id}`, { status: "todo" }), "reopen"); tk.done = false;
        label = "reopen a completed task"; return true;
      },
      async deleteTask() {
        const tk = any(live(tasks)); if (!tk) return false;
        must(await ctx.api("DELETE", `/tasks/${tk.id}`), "delete task"); tk.deleted = true;
        label = "delete a task"; return true;
      },
      async restoreTask() {
        const tk = any(tasks.filter((x) => x.deleted)); if (!tk) return false;
        const r = await ctx.api("PATCH", `/tasks/${tk.id}/restore`);
        ctx.check("action", r.ok, `step ${step + 1}: restoring a deleted task is accepted`, `${r.status}`);
        tk.deleted = false; label = "restore a deleted task"; return true;
      },
      async refusedEdit() {
        const tk = any(live(tasks)); if (!tk) return false;
        const r = await ctx.api("PATCH", `/tasks/${tk.id}`, { dueDate: "2026-02-31x" });
        ctx.check("action", r.status >= 400 && r.status < 500, `step ${step + 1}: a malformed date is refused`, `${r.status}`);
        label = "a refused edit (changes nothing)"; return true;
      },
      async addEvent() {
        const forPerson = ctx.rng() < 0.4;
        const ev: Ev = { id: "", title: `${ctx.tag} event ${step}`, date: futureDay(), deleted: false, forPerson };
        const r = must(await ctx.api("POST", "/events", { title: ev.title, date: ev.date, time: "10:00", ...link(forPerson) }), "event");
        ev.id = r.id; events.push(ev); ctx.cleanup(() => ctx.api("DELETE", `/events/${ev.id}`));
        label = `add an event on ${ev.date}${forPerson ? " for Sam" : ""}`; return true;
      },
      async moveEvent() {
        const ev = any(live(events)); if (!ev) return false;
        const d = futureDay(); must(await ctx.api("PATCH", `/events/${ev.id}`, { date: d }), "move event"); ev.date = d;
        label = `move an event to ${d}`; return true;
      },
      async deleteEvent() {
        const ev = any(live(events)); if (!ev) return false;
        must(await ctx.api("DELETE", `/events/${ev.id}`), "delete event"); ev.deleted = true;
        label = "delete an event"; return true;
      },
      async addExpense() {
        const forPerson = ctx.rng() < 0.4, amt = amount();
        const r = must(await ctx.api("POST", "/expenses", { amount: amt, description: `${ctx.tag} spend ${step}`, category: ctx.pick(["food", "shopping", "transport"]), date: ctx.today, ...link(forPerson) }), "expense");
        exps.push({ id: r.id, amount: amt, deleted: false, forPerson }); ctx.cleanup(() => ctx.api("DELETE", `/expenses/${r.id}`));
        label = `spend ${amt}${forPerson ? " for Sam" : ""}`; return true;
      },
      async editExpense() {
        const x = any(live(exps)); if (!x) return false;
        const amt = amount(); must(await ctx.api("PATCH", `/expenses/${x.id}`, { amount: amt }), "edit expense"); x.amount = amt;
        label = `change an expense to ${amt}`; return true;
      },
      async deleteExpense() {
        const x = any(live(exps)); if (!x) return false;
        must(await ctx.api("DELETE", `/expenses/${x.id}`), "delete expense"); x.deleted = true;
        label = "delete an expense"; return true;
      },
      async habitCheckin() {
        if (!habit) {
          const h = must(await ctx.api("POST", "/habits", { name: `${ctx.tag} stretch`, frequency: "daily" }), "habit");
          habit = { id: h.id, checkins: 0 }; ctx.cleanup(() => ctx.api("DELETE", `/habits/${h.id}`));
        }
        const h = habit!;
        const day = O.addDays(ctx.today, -ctx.int(0, 6));
        const before = await ctx.db.count("habit_checkins", `habit_id=eq.${h.id}&date=eq.${day}`);
        await ctx.api("POST", `/habits/${h.id}/checkin`, { date: day });
        if (before === 0) h.checkins++;
        label = `check in the habit on ${day}${before ? " (again — adds nothing)" : ""}`; return true;
      },
      async addJournal() {
        const r = must(await ctx.api("POST", "/journal", { date: ctx.today, content: `${ctx.tag} entry ${step}: a calm walk after work.` }), "journal");
        const id = r.id ?? r.entry?.id; journal.push(id); ctx.cleanup(() => ctx.api("DELETE", `/journal/${id}`));
        label = "write a journal entry"; return true;
      },
      async addNote() {
        const title = `${ctx.tag} note ${step}`;
        const r = must(await ctx.api("POST", "/notes", { title, content: `- [ ] item ${step}` }), "note");
        const id = r.id ?? r.note?.id; notes.push({ id, title, deleted: false }); ctx.cleanup(() => ctx.api("DELETE", `/notes/${id}`));
        label = "write a note"; return true;
      },
      async renameNote() {
        const n = any(live(notes)); if (!n) return false;
        n.title = `${n.title} (edited ${step})`; must(await ctx.api("PATCH", `/notes/${n.id}`, { title: n.title }), "rename note");
        label = "rename a note"; return true;
      },
      async deleteNote() {
        const n = any(live(notes)); if (!n) return false;
        must(await ctx.api("DELETE", `/notes/${n.id}`), "delete note"); n.deleted = true;
        label = "delete a note"; return true;
      },
      async atOnce() {
        // two writes at the same moment: a new task and an expense
        const amt = amount();
        const [a, b] = await Promise.all([
          ctx.api("POST", "/tasks", { title: `${ctx.tag} task ${step} (at once)`, dueDate: ctx.today }),
          ctx.api("POST", "/expenses", { amount: amt, description: `${ctx.tag} spend ${step} (at once)`, category: "food", date: ctx.today }),
        ]);
        const tk = must(a, "task at once"), x = must(b, "expense at once");
        tasks.push({ id: tk.id, title: `${ctx.tag} task ${step} (at once)`, due: ctx.today, done: false, deleted: false, forPerson: false });
        exps.push({ id: x.id, amount: amt, deleted: false, forPerson: false });
        ctx.cleanup(() => ctx.api("DELETE", `/tasks/${tk.id}`)); ctx.cleanup(() => ctx.api("DELETE", `/expenses/${x.id}`));
        label = "a task and an expense at the same moment"; return true;
      },
    };
    const weights: Array<[keyof typeof ops, number]> = [
      ["addTask", 4], ["moveTask", 2], ["completeTask", 2], ["reopenTask", 1], ["deleteTask", 2], ["restoreTask", 1], ["refusedEdit", 1],
      ["addEvent", 3], ["moveEvent", 2], ["deleteEvent", 1], ["addExpense", 3], ["editExpense", 2], ["deleteExpense", 1],
      ["habitCheckin", 2], ["addJournal", 1], ["addNote", 2], ["renameNote", 1], ["deleteNote", 1], ["atOnce", 1],
    ];
    const total = weights.reduce((s, [, w]) => s + w, 0);
    const choose = () => { let r = ctx.rng() * total; for (const [k, w] of weights) { if ((r -= w) < 0) return k; } return weights[0][0]; };

    // ── the check after every step ────────────────────────────────────────
    const verify = async () => {
      const S = `step ${step} (${label})`;
      // rows
      const bad: string[] = [];
      for (const tk of tasks) {
        const row = await ctx.db.row("tasks", tk.id);
        const isGone = !row || row.deleted_at != null;
        if (isGone !== tk.deleted) bad.push(`task ${tk.title}: deleted=${isGone}, model ${tk.deleted}`);
        else if (!tk.deleted && ((row.status === "done") !== tk.done || (row.due_date ?? null) !== tk.due)) bad.push(`task ${tk.title}: ${row.status}/${row.due_date}, model ${tk.done ? "done" : "open"}/${tk.due}`);
      }
      for (const ev of events) {
        const row = await ctx.db.row("events", ev.id);
        const isGone = !row || row.deleted_at != null;
        if (isGone !== ev.deleted || (!ev.deleted && row.date !== ev.date)) bad.push(`event ${ev.title}: ${isGone ? "gone" : row.date}, model ${ev.deleted ? "gone" : ev.date}`);
      }
      for (const x of exps) {
        const row = await ctx.db.row("expenses", x.id);
        const isGone = !row || row.deleted_at != null;
        if (isGone !== x.deleted || (!x.deleted && Number(row.amount) !== x.amount)) bad.push(`expense ${x.id.slice(0, 8)}: ${isGone ? "gone" : row.amount}, model ${x.deleted ? "gone" : x.amount}`);
      }
      if (habit) { const n = await ctx.db.count("habit_checkins", `habit_id=eq.${habit.id}`); if (n !== habit.checkins) bad.push(`habit check-ins ${n}, model ${habit.checkins}`); }
      ctx.check("db", bad.length === 0, `${S}: every stored row equals the model`, bad.slice(0, 4).join("; "));

      // counts
      const stats = must(await ctx.api("GET", "/stats"), "stats");
      const liveTasks = live(tasks);
      ctx.same("derived", [stats.totalTasks - stats0.totalTasks, stats.activeTasks - stats0.activeTasks],
        [liveTasks.length, liveTasks.filter((x) => !x.done).length], `${S}: task counts (total, active)`);
      const spend = must(await ctx.api("GET", "/dashboard-enhanced"), "dashboard").financeSnapshot?.totalMonthlySpend;
      ctx.near("derived", O.cents(spend - spend0), O.cents(live(exps).reduce((s, x) => s + x.amount, 0)), `${S}: this month's spending`, 0.005);

      // calendar
      const items = listOf(must(await ctx.api("GET", `/calendar/timeline?start=${from}&end=${to}`), "timeline"));
      const calBad: string[] = [];
      for (const tk of tasks) {
        const on = items.filter((i: any) => i.sourceId === tk.id);
        const want = !tk.deleted && tk.due ? 1 : 0;
        if (on.length !== want) calBad.push(`task ${tk.title}: ${on.length} on the calendar, model ${want}`);
        else if (want && (on[0].date !== tk.due || !!on[0].completed !== tk.done)) calBad.push(`task ${tk.title}: ${on[0].date}/${on[0].completed ? "done" : "open"}, model ${tk.due}/${tk.done ? "done" : "open"}`);
      }
      for (const ev of events) {
        const on = items.filter((i: any) => i.sourceId === ev.id);
        if (on.length !== (ev.deleted ? 0 : 1) || (!ev.deleted && on[0].date !== ev.date)) calBad.push(`event ${ev.title}: ${on.map((i: any) => i.date).join(",") || "absent"}, model ${ev.deleted ? "absent" : ev.date}`);
      }
      ctx.check("derived", calBad.length === 0, `${S}: the Calendar shows every dated task and event on its day, and nothing deleted`, calBad.slice(0, 4).join("; "));

      // the family member's page
      const d = must(await ctx.api("GET", `/profiles/${person.id}/detail`), "person detail");
      const ids = (k: string) => new Set(listOf(d[k]).map((r: any) => r.id));
      const want = (xs: Array<{ id: string; deleted: boolean; forPerson: boolean }>) => new Set(xs.filter((x) => x.forPerson && !x.deleted).map((x) => x.id));
      const eq = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
      const mine = (s: Set<string>, xs: Array<{ id: string }>) => new Set([...s].filter((id) => xs.some((x) => x.id === id)));
      const pt = mine(ids("relatedTasks"), tasks), pe = mine(ids("relatedEvents"), events), px = mine(ids("relatedExpenses"), exps);
      ctx.check("derived", eq(pt, want(tasks)) && eq(pe, want(events)) && eq(px, want(exps)), `${S}: Sam's page lists exactly Sam's live tasks, events and expenses`,
        JSON.stringify({ tasks: [pt.size, want(tasks).size], events: [pe.size, want(events).size], expenses: [px.size, want(exps).size] }));

      // journal and notes lists
      if (journal.length) {
        const js = new Set(listOf(must(await ctx.api("GET", "/journal"), "journal")).map((r: any) => r.id));
        ctx.check("derived", journal.every((id) => js.has(id)), `${S}: the journal lists every entry written`);
      }
      if (notes.length) {
        const ns = listOf(must(await ctx.api("GET", "/notes"), "notes"));
        const nb = notes.filter((n) => { const r = ns.find((x: any) => x.id === n.id); return n.deleted ? !!r : !r || r.title !== n.title; });
        ctx.check("derived", nb.length === 0, `${S}: the notes list has every live note under its current title, and no deleted one`, nb.map((n) => n.title).join("; "));
      }
    };

    // ── the walk ─────────────────────────────────────────────────────────
    const steps = ctx.int(14, 20);
    while (step < steps) {
      const op = choose();
      if (!(await ops[op]())) continue;
      step++;
      ctx.step(`${step}. ${label}`);
      await verify();
    }
    ctx.check("action", step === steps, `${steps} random steps ran`);

    // ── the screens: no reload, a reload, and after signing out and in ───
    const openTask = live(tasks).find((x) => !x.done && !x.forPerson); // the Tasks page is scoped to the account holder (Rule 4)
    const goneTask = tasks.find((x) => x.deleted && !x.forPerson);
    const pageShows = async (s: any, phase: string) => {
      const L = (x: string) => `[${s.surface}] ${phase}: ${x}`;
      await s.page.evaluate(() => { window.location.hash = "#/tasks"; });
      await s.page.waitForSelector(t("page-tasks"), { timeout: 30000 });
      if (openTask) ctx.check("screen", await s.page.locator(t(`card-task-${openTask.id}`)).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false), L("an open task is listed"));
      if (goneTask) { await sleep(800); ctx.check("screen", (await s.page.locator(t(`card-task-${goneTask.id}`)).count()) === 0, L("a deleted task is not")); }
      await s.page.evaluate((id: string) => { window.location.hash = `#/profiles/${id}`; }, person.id);
      const forSam = live(tasks).filter((x) => x.forPerson)[0] ?? null;
      const samLine = forSam?.title ?? live(events).filter((x) => x.forPerson)[0]?.title ?? null;
      if (samLine) ctx.check("screen", await s.page.getByText(samLine).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false), L(`Sam's page shows "${samLine.replace(ctx.tag, "<tag>")}"`));
    };
    const signOutAndIn = async (s: any) => {
      await s.page.evaluate(() => { window.location.hash = "#/settings"; });
      const out = s.page.locator(t("button-signout-settings")).locator("visible=true").first();
      await out.waitFor({ timeout: 30000 });
      await (s.surface === "phone" ? out.tap() : out.click());
      const yes = s.page.locator(t("button-confirm-signout")).locator("visible=true").first();
      await yes.waitFor({ timeout: 15000 });
      await (s.surface === "phone" ? yes.tap() : yes.click());
      const email = s.page.locator(t("input-signin-email"));
      const signedOut = await email.waitFor({ timeout: 20000 }).then(() => true).catch(async () => {
        const start = s.page.getByRole("button", { name: /sign in|log in|get started/i }).first();
        await start.click({ timeout: 10000 }).catch(() => undefined);
        await s.page.locator(t("tab-signin")).click({ timeout: 5000 }).catch(() => undefined);
        return email.waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
      });
      ctx.check("screen", signedOut, `[${s.surface}] signing out reaches the sign-in screen`);
      for (let attempt = 0; attempt < 4; attempt++) {
        await email.fill(LIVE_EMAIL);
        await requireLiveTestAccount(); // a test account, or the run stops
        await s.page.fill(t("input-signin-password"), LIVE_PASSWORD);
        const btn = s.page.locator(t("button-signin")).locator("visible=true").first();
        await (s.surface === "phone" ? btn.tap() : btn.click());
        const outcome = await Promise.race([
          // signing in again returns to the page signed out from (Settings), not always the dashboard
          email.waitFor({ state: "hidden", timeout: 30000 }).then(() => s.page.waitForSelector("[data-app-shell]", { timeout: 15000 })).then(() => "in"),
          s.page.getByText(/too many attempts/i).first().waitFor({ timeout: 30000 }).then(() => "limited"),
        ]).catch(() => "neither");
        if (outcome === "in") return true;
        if (outcome !== "limited") {
          await ctx.ui!.shot(s.page, `life-signin-${s.surface}`);
          ctx.step(`[${s.surface}] after signing in: ${s.page.url()} — ${(await s.page.locator("body").innerText().catch(() => "")).slice(0, 300).replace(/\n/g, " | ")}`);
          return false;
        }
        await sleep(65000); // the sign-in route's per-address limit (shared by parallel runs on one machine)
      }
      return false;
    };
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      await pageShows(s, "without a reload");
      await s.page.reload(); await s.page.waitForSelector(t("page-dashboard") + "," + t("page-profile-detail") + "," + "body", { timeout: 30000 }).catch(() => undefined);
      await pageShows(s, "after a reload");
      ctx.check("screen", await signOutAndIn(s), `[${s.surface}] signing back in opens the app again`);
      await pageShows(s, "after signing out and in");
    }
  },
});
