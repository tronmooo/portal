// The chat's own doors (the "AI chat & search" data type), read back from the
// tables they write:
//  - POST /api/chat: a turn is ONE run row (ai_chat_runs, keyed by the message
//    id the app sends) and one action-log row per record it made, naming that
//    record — and the same message id sent again replays the run instead of
//    making the record twice (Rule 22).
//  - POST /api/chat/confirm-extraction: the fields a person ticks in an
//    upload's review land on the profile they chose, exactly those fields, with
//    the document recorded as their source; nothing else on the profile moves.
import { scenario, must, type Ctx } from "../framework";

const enc = encodeURIComponent;

scenario({
  id: "api-rest.chat-turn-ledger",
  title: "A chat turn writes one run row and an action-log row naming the record it made; the same message id sent again makes nothing new",
  area: "AI chat",
  chat: true,
  covers: ["chat.create.api"],
  requires: ["action", "db", "derived"],
  run: async (ctx) => {
    const title = `${ctx.tag} Water the ferns`;
    const messageId = `${ctx.tag}-msg-1`.toLowerCase();
    const since = new Date(Date.now() - 2000).toISOString();
    const body = { message: `Add a task called "${title}".`, history: [], sourceMessageId: messageId };
    const r1 = must(await ctx.api("POST", "/chat", body), "chat turn");
    ctx.check("action", typeof (r1?.reply ?? r1?.response ?? "") === "string", "the chat answered");
    const tasks = await ctx.db.rows("tasks", `title=eq.${enc(title)}&deleted_at=is.null`);
    for (const t of tasks) ctx.cleanup(() => ctx.api("DELETE", `/tasks/${t.id}`));
    ctx.same("db", tasks.length, 1, "the turn made one task");
    const runs = await ctx.db.rows("ai_chat_runs", `request_id=eq.${enc(messageId)}`);
    ctx.check("db", runs.length === 1 && runs[0].status === "completed", "one run row for the message, completed", JSON.stringify(runs.map((r: any) => [r.status, r.error])));
    const logged = (await ctx.db.rows("ai_action_log", `created_at=gte.${since}&order=created_at.asc`))
      .filter((l: any) => l.entity_type === "task" && l.entity_id === tasks[0]?.id);
    ctx.same("db", logged.length, 1, "one action-log row names the task it made");
    ctx.check("derived", String(logged[0]?.entity_name ?? "").includes(title) || String(JSON.stringify(logged[0]?.after ?? "")).includes(title),
      "the logged record is the stored one (its title)", JSON.stringify(logged[0] ?? null).slice(0, 200));

    // the same message id again (a retried send): replayed, nothing new written
    await ctx.api("POST", "/chat", body);
    ctx.same("db", (await ctx.db.rows("tasks", `title=eq.${enc(title)}&deleted_at=is.null`)).length, 1, "sending the same message id again makes no second task (Rule 22)");
    ctx.same("db", (await ctx.db.rows("ai_chat_runs", `request_id=eq.${enc(messageId)}`)).length, 1, "and no second run row");
  },
});

scenario({
  id: "api-rest.confirm-extraction",
  title: "Confirming an upload's review writes exactly the ticked fields onto the chosen profile, with the document as their source; nothing else moves",
  area: "Documents",
  covers: ["chat.complete.api"],
  requires: ["action", "db", "derived"],
  run: async (ctx) => {
    const car = must(await ctx.api("POST", "/profiles", { type: "vehicle", type_key: "vehicle", name: `${ctx.tag} Confirm Car`, fields: { make: "Honda", color: "Blue", mileage: 52000 } }), "car");
    ctx.cleanup(() => ctx.api("DELETE", `/profiles/${car.id}`));
    const doc = must(await ctx.api("POST", "/documents", {
      name: `${ctx.tag} oil change receipt`, type: "vehicle_service_receipt", mimeType: "application/pdf",
      extractedData: { currentMileage: 61234, serviceDate: "2026-11-02", oilType: "0W-20 synthetic", shopName: "Corner Garage" },
    }), "document");
    ctx.cleanup(() => ctx.api("POST", `/documents/${doc.id}/purge`));
    const before = (await ctx.db.row("profiles", car.id)).fields;

    const res = must(await ctx.api("POST", "/chat/confirm-extraction", {
      extractionId: doc.id, targetProfileId: car.id,
      confirmedFields: [
        { key: "currentMileage", value: { value: 61234, confidence: 0.97 } },
        { key: "oilType", value: "0W-20 synthetic" },
      ],
      createCalendarEvents: [], trackerEntries: [],
    }), "confirm");
    ctx.check("action", res?.success === true && (res?.failures ?? []).length === 0, "the review was saved", JSON.stringify(res).slice(0, 200));
    const after = (await ctx.db.row("profiles", car.id)).fields;
    ctx.same("db", Number(after.mileage), 61234, "the ticked mileage replaced the stored one under its canonical key");
    ctx.check("db", !("currentMileage" in after), "no second spelling of mileage was added beside it");
    ctx.same("db", after.oilType, "0W-20 synthetic", "the ticked oil type is stored");
    ctx.check("db", !("shopName" in after) && !("serviceDate" in after), "fields that were not ticked were not written");
    ctx.check("derived", after.make === before.make && after.color === before.color, "the profile's other fields are unchanged");
    const prov = JSON.stringify(after._docFields ?? after._fieldSources ?? {});
    ctx.check("derived", prov.includes(doc.id), "the written fields name the document as their source", prov.slice(0, 200));
  },
});

scenario({
  id: "ui-chat.send-message",
  title: "Typing a request in the chat box and sending it (mouse and touch): one record is stored, the reply names it, and the list it belongs to shows it without a reload; a double press sends once",
  area: "AI chat",
  chat: true,
  browser: true,
  covers: ["chat.create.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    const t = (id: string) => `[data-testid="${id}"]`;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const title = `${ctx.tag} ${s.surface} call the vet`;
      let loads = 0; const onLoad = () => { loads++; }; s.page.on("load", onLoad);
      await s.page.evaluate(() => { location.hash = "#/chat"; });
      const box = s.page.locator(t("input-chat")).locator("visible=true").first();
      await box.waitFor({ timeout: 30000 });
      await box.fill(`Add a task called "${title}".`);
      const send = s.page.locator(t("button-send")).locator("visible=true").first();
      // a double press of Send: one message, one task
      if (s.surface === "phone") { await send.tap(); await send.tap().catch(() => undefined); } else { await send.dblclick(); }
      let rows: any[] = [];
      for (let i = 0; i < 60 && rows.length === 0; i++) { rows = await ctx.db.rows("tasks", `title=eq.${encodeURIComponent(title)}&deleted_at=is.null`); if (!rows.length) await sleep(1000); }
      await sleep(4000);
      rows = await ctx.db.rows("tasks", `title=eq.${encodeURIComponent(title)}&deleted_at=is.null`);
      for (const r of rows) ctx.cleanup(() => ctx.api("DELETE", `/tasks/${r.id}`));
      ctx.check("action", rows.length >= 1, L("the message made the task"));
      ctx.same("db", rows.length, 1, L("one task, however Send was pressed"));
      const replied = await s.page.getByText(title).locator("visible=true").first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
      ctx.check("screen", replied, L("the conversation names the task it made"));
      await s.page.evaluate(() => { location.hash = "#/tasks"; });
      const listed = rows[0] ? await s.page.locator(t(`card-task-${rows[0].id}`)).first().waitFor({ timeout: 20000 }).then(() => true).catch(() => false) : false;
      ctx.check("screen", listed, L("Tasks lists it without a reload"));
      ctx.same("screen", loads, 0, L("none of this reloaded the page"));
      s.page.off("load", onLoad);
    }
  },
});
