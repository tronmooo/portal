// What a person sees when the network or the session lets them down mid-save
// (desktop mouse, phone touch). Each case checks the stored rows straight from
// the database and what the screen claims.
import { showEveryTask } from "../tasks-view";
import { scenario, type Ctx } from "../framework";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const vis = (s: any, sel: string) => s.page.locator(sel).locator("visible=true").first();
const tapIt = (s: any, loc: any) => (s.surface === "phone" ? loc.tap() : loc.click());
const goto = async (s: any, route: string, pageId: string) => {
  await s.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, route);
  await s.page.waitForSelector(t(pageId), { timeout: 30000 });
  if (route === "/tasks") await showEveryTask(s);
};
const taskRows = (ctx: Ctx, title: string) => ctx.db.rows("tasks", `title=eq.${encodeURIComponent(title)}&deleted_at=is.null`);

scenario({
  id: "resilience.session-expired-save",
  title: "A save answered 'session expired' (401): when the session can be refreshed the save recovers on its own and stores the task once; when it cannot, nothing is stored or claimed (mouse and touch)",
  area: "Resilience",
  browser: true,
  covers: ["task.create.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      // ── 1. the session can be refreshed: the app's interceptor refreshes it
      // and sends the save again (client/src/lib/auth.tsx) — one task, listed
      const title = `${ctx.tag} ${s.surface} renew passport`;
      await goto(s, "/tasks", "page-tasks");
      await tapIt(s, vis(s, t("button-new-task")));
      await vis(s, t("input-task-title")).fill(title);
      let refused = 0;
      const once = async (route: any) => {
        if (route.request().method() === "POST" && refused === 0) { refused++; return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Session expired" }) }); }
        return route.fallback();
      };
      await s.page.route("**/api/tasks", once);
      await tapIt(s, vis(s, t("button-submit-task")));
      let rows: any[] = [];
      for (let i = 0; i < 24 && rows.length === 0; i++) { rows = await taskRows(ctx, title); if (!rows.length) await sleep(500); }
      await sleep(1500);
      rows = await taskRows(ctx, title);
      for (const r of rows) ctx.cleanup(() => ctx.api("DELETE", `/tasks/${r.id}`));
      await s.page.unroute("**/api/tasks", once);
      ctx.check("action", refused === 1, L("the first save was answered 401"));
      ctx.same("db", rows.length, 1, L("the refreshed session's retry stores the task once, not twice"));
      const listed = rows[0] ? await s.page.locator(t(`card-task-${rows[0].id}`)).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false) : false;
      ctx.check("screen", listed, L("the task is listed without a reload"));

      // ── 2. the session cannot be refreshed: nothing stored, nothing claimed
      const title2 = `${ctx.tag} ${s.surface} call the bank`;
      await tapIt(s, vis(s, t("button-new-task")));
      await vis(s, t("input-task-title")).fill(title2);
      const always401 = (route: any) => (route.request().method() === "POST" ? route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Session expired" }) }) : route.fallback());
      const refreshFails = (route: any) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_grant", error_description: "Refresh Token Not Found" }) });
      await s.page.route("**/api/tasks", always401);
      await s.page.route("**/auth/v1/token**", refreshFails);
      await tapIt(s, vis(s, t("button-submit-task")));
      await sleep(3500);
      ctx.same("db", (await taskRows(ctx, title2)).length, 0, L("with no session to refresh, nothing is stored"));
      const claimed = await s.page.getByText(title2).locator("visible=true").count().catch(() => 0);
      const signIn = await s.page.locator(t("input-signin-email")).isVisible().catch(() => false);
      const textKept = await s.page.locator(t("input-task-title")).inputValue().then((v: string) => v === title2).catch(() => false);
      ctx.check("screen", signIn || textKept, L("the app asks to sign in again, or keeps the typed task — it never pretends it saved"), JSON.stringify({ signIn, textKept, shownAnywhere: claimed }));
      await s.page.unroute("**/api/tasks", always401);
      await s.page.unroute("**/auth/v1/token**", refreshFails);
      if (signIn) { await s.page.reload(); await sleep(3000); } // the stored session is still valid: back in for the next surface
      else { await s.page.keyboard.press("Escape").catch(() => undefined); }
    }
  },
});

scenario({
  id: "resilience.reload-mid-save",
  title: "A page reloaded while its save is still unanswered: the server's one task is listed after the reload, never two and never none (mouse and touch)",
  area: "Resilience",
  browser: true,
  covers: ["task.create.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const title = `${ctx.tag} ${s.surface} book dentist`;
      await goto(s, "/tasks", "page-tasks");
      await tapIt(s, vis(s, t("button-new-task")));
      await vis(s, t("input-task-title")).fill(title);
      // the request reaches the server; its answer is held while the page reloads
      const hold = async (route: any) => {
        if (route.request().method() !== "POST") return route.fallback();
        const res = await route.fetch().catch(() => null);
        await sleep(4000);
        await route.fulfill({ response: res! }).catch(() => undefined);
      };
      await s.page.route("**/api/tasks", hold);
      await tapIt(s, vis(s, t("button-submit-task")));
      let rows: any[] = [];
      for (let i = 0; i < 20 && rows.length === 0; i++) { rows = await taskRows(ctx, title); if (!rows.length) await sleep(250); }
      ctx.check("action", rows.length >= 1, L("the save reached the server before the reload"));
      await s.page.reload();
      await s.page.unroute("**/api/tasks", hold).catch(() => undefined);
      await s.page.waitForSelector(t("page-tasks"), { timeout: 30000 }).catch(() => undefined);
      await sleep(2500);
      rows = await taskRows(ctx, title);
      for (const r of rows) ctx.cleanup(() => ctx.api("DELETE", `/tasks/${r.id}`));
      ctx.same("db", rows.length, 1, L("one task is stored, not two"));
      const listed = rows[0] ? await s.page.locator(t(`card-task-${rows[0].id}`)).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false) : false;
      ctx.check("screen", listed, L("after the reload the list shows it"));
    }
  },
});

scenario({
  id: "resilience.offline-save",
  title: "A save made with the network down: the task is stored at most once after the connection returns, and until then the screen keeps the typed text instead of claiming it saved (mouse and touch)",
  area: "Resilience",
  browser: true,
  covers: ["task.create.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const title = `${ctx.tag} ${s.surface} pick up prescription`;
      await goto(s, "/tasks", "page-tasks");
      await tapIt(s, vis(s, t("button-new-task")));
      await vis(s, t("input-task-title")).fill(title);
      const browserCtx = s.page.context();
      await browserCtx.setOffline(true);
      try {
        await tapIt(s, vis(s, t("button-submit-task")));
        await sleep(4000);
        ctx.same("db", (await taskRows(ctx, title)).length, 0, L("nothing reaches the server while offline"));
        // Two honest answers: the form is back with the text, or the save is
        // held for the connection — then the row says it is not saved yet and
        // closing the tab warns (the held save lives only in this tab).
        const textKept = await s.page.locator(t("input-task-title")).locator("visible=true").first().inputValue().then((v: string) => v === title).catch(() => false);
        const unsavedMarked = await s.page.locator('[data-testid^="task-unsaved-"]').locator("visible=true").first().innerText().catch(() => "");
        const leaveWarns = await s.page.evaluate(() => {
          const e = new Event("beforeunload", { cancelable: true });
          window.dispatchEvent(e);
          return e.defaultPrevented;
        });
        await ctx.ui!.shot(s.page, `offline-save-${s.surface}`);
        ctx.check("screen", textKept || (/not saved yet/i.test(unsavedMarked) && leaveWarns),
          L("nothing is lost: the form keeps the text, or the row says it is not saved yet and leaving the tab warns"),
          JSON.stringify({ textKept, unsavedMarked, leaveWarns }));
      } finally {
        await browserCtx.setOffline(false);
      }
      // back online: whatever the app does on its own, the task is never stored twice
      await sleep(6000);
      let rows = await taskRows(ctx, title);
      ctx.check("db", rows.length <= 1, L("reconnecting never stores the task twice"), `${rows.length} rows`);
      // the person saves again from the kept form: exactly one task, listed
      if (rows.length === 0) {
        const input = s.page.locator(t("input-task-title")).locator("visible=true").first();
        if (await input.isVisible().catch(() => false)) await tapIt(s, vis(s, t("button-submit-task")));
        for (let i = 0; i < 24 && rows.length === 0; i++) { await sleep(500); rows = await taskRows(ctx, title); }
      }
      await sleep(1500);
      rows = await taskRows(ctx, title);
      for (const r of rows) ctx.cleanup(() => ctx.api("DELETE", `/tasks/${r.id}`));
      ctx.check("action", rows.length >= 1, L("saving again once online stores it"));
      ctx.same("db", rows.length, 1, L("one task in the end"));
      const listed = rows[0] ? await s.page.locator(t(`card-task-${rows[0].id}`)).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false) : false;
      ctx.check("screen", listed, L("the list shows it without a reload"));
    }
  },
});
