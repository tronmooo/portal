// Adding a person by hand, from the People page (desktop mouse, phone touch).
// No screen offered it before 2026-11-28 (the quick-create button that opened
// the dialog was removed on 2026-05-06; the dialog was opened only for assets
// and liabilities): a person could be added only through the chat.
import { scenario, type Ctx } from "../framework";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const vis = (s: any, sel: string) => s.page.locator(sel).locator("visible=true").first();
const tapIt = (s: any, loc: any) => (s.surface === "phone" ? loc.tap() : loc.click());

scenario({
  id: "ui-gaps-c.person-create",
  title: "Adding a person from the People page (mouse and touch): Cancel writes nothing, a double press makes one person, it is listed and opens without a reload",
  area: "People",
  browser: true,
  covers: ["profile.create.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx: Ctx) => {
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const name = `${ctx.tag} ${s.surface} Avery`;
      const q = `name=eq.${encodeURIComponent(name)}`;
      let loads = 0; const onLoad = () => { loads++; }; s.page.on("load", onLoad);
      await s.page.evaluate(() => { location.hash = "#/profiles"; });
      await vis(s, t("button-add-person")).waitFor({ timeout: 20000 });

      // Cancel writes nothing
      await tapIt(s, vis(s, t("button-add-person")));
      const dlg = s.page.locator(t("dialog-create-profile"));
      await dlg.waitFor({ timeout: 10000 });
      const offered = (await dlg.innerText()).replace(/\s+/g, " ");
      ctx.check("screen", /person/i.test(offered) && !/mortgage|credit card|auto loan/i.test(offered), L("the dialog offers people types, not assets or debts"), offered.slice(0, 160));
      await s.page.keyboard.press("Escape"); await sleep(600);
      ctx.same("db", await ctx.db.count("profiles", q), 0, L("closing the dialog writes nothing"));

      // create, with a double press on the last button
      await tapIt(s, vis(s, t("button-add-person")));
      await dlg.waitFor({ timeout: 10000 });
      await tapIt(s, dlg.getByText(/^Person$/).first());
      await tapIt(s, vis(s, t("btn-next-create-profile")));
      await vis(s, t("input-profile-name")).fill(name);
      // the person form's own required fields (registry: Full Name, Relationship)
      await vis(s, '[role="dialog"] [id="full_name"]').fill(name);
      await tapIt(s, vis(s, '[role="dialog"] [id="relationship"]'));
      await tapIt(s, s.page.getByRole("option", { name: "Friend" }).first());
      const submit = vis(s, t("btn-submit-create-profile"));
      if (s.surface === "phone") { await submit.tap(); await submit.tap().catch(() => undefined); } else { await submit.dblclick(); }
      let rows: any[] = [];
      for (let i = 0; i < 30 && !rows.length; i++) { rows = await ctx.db.rows("profiles", q); if (!rows.length) await sleep(500); }
      await sleep(1500);
      rows = await ctx.db.rows("profiles", q);
      for (const r of rows) ctx.cleanup(() => ctx.api("DELETE", `/profiles/${r.id}`));
      ctx.check("action", rows.length >= 1, L("the dialog added the person"));
      ctx.check("db", rows.length === 1 && rows[0].type === "person" && rows[0].type_key === "person", L("one person row, type person, type_key person"), JSON.stringify(rows.map((r: any) => [r.type, r.type_key])));
      ctx.check("db", JSON.stringify(rows[0]?.fields ?? {}).includes("Friend"), L("the relationship picked is stored on the person"), JSON.stringify(rows[0]?.fields ?? {}).slice(0, 160));
      const listed = must2(await ctx.api("GET", "/profiles"));
      ctx.check("action", listed.some((p: any) => p.id === rows[0]?.id), L("the profile list route returns it"));
      const opened = rows[0] ? await s.page.waitForFunction((id: string) => location.hash.includes(id), rows[0].id, { timeout: 10000 }).then(() => true).catch(() => false) : false;
      ctx.check("screen", opened, L("the new person's page opens"));
      await s.page.evaluate(() => { location.hash = "#/profiles"; });
      const shown = await s.page.getByText(name).locator("visible=true").first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
      ctx.check("screen", shown, L("the People page lists them without a reload"));
      ctx.same("screen", loads, 0, L("none of this reloaded the page"));
      s.page.off("load", onLoad);
    }
  },
});
function must2(r: any) { if (!r.ok) throw new Error(`GET /profiles ${r.status}`); return Array.isArray(r.data) ? r.data : []; }
