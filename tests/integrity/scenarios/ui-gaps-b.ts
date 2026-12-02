// Screen operations no other scenario drove, held to the integrity standard
// (tests/integrity/README.md): each is done on the real screen as a desktop
// mouse AND a phone with touch, then the stored rows are read straight from
// the database, the figures that depend on them are checked against our own
// arithmetic, the other screens that show them are checked without a reload,
// a closed form / a failed request writes nothing, a double press makes one.
//
//  - bankLedger.create.ui / bankLedger.cancel.ui: the statement import
//    (Settings → Import from ChatGPT, components/ChatGPTImportDialog.tsx) and
//    its Undo in the import history. The import needs no AI: the person pastes
//    the JSON their own assistant produced; the app validates and plans it.
//  - chat.complete.ui: confirming an upload's review (pages/document-review.tsx),
//    reached the way a person reaches it — a file attached in Chat. On a stack
//    with no AI provider the upload of a file already on record (its content
//    hash) rebuilds the review from the stored fields with no model call
//    (server/ai-engine.ts processFileUpload, the re-upload guard).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scenario, must, type Ctx, settleAsAnotherDevice } from "../framework";
import * as O from "../oracle";
import { SMOKE_USER_ID } from "../../smoke/fixture/account";
import { fetchWithRateLimitRetry } from "../../smoke/fixture/api";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

const surfaces = (ctx: Ctx) => [ctx.ui!.desktop, ctx.ui!.phone];
const vis = (s: any, sel: string) => s.page.locator(sel).locator("visible=true").first();
const tapIt = (s: any, loc: any, opts: any = {}) => (s.surface === "phone" ? loc.tap(opts) : loc.click(opts));
const seen = (loc: any, ms = 12000) => loc.waitFor({ timeout: ms }).then(() => true).catch(() => false);
const goto = async (s: any, route: string, pageId: string) => {
  await s.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, route);
  if (pageId) await s.page.waitForSelector(t(pageId), { timeout: 30000 });
  else { await s.page.waitForFunction((r: string) => window.location.hash.startsWith(`#${r}`), route, { timeout: 15000 }); await s.page.waitForSelector("main", { timeout: 30000 }); }
};
async function waitRows(ctx: Ctx, table: string, query: string, want: (n: number) => boolean, ms = 12000): Promise<any[]> {
  const until = Date.now() + ms;
  for (;;) {
    const rows = await ctx.db.rows(table, query);
    if (want(rows.length) || Date.now() > until) return rows;
    await sleep(500);
  }
}
/** Two presses as fast as a hand can: a double click with the mouse, two taps by touch. */
async function pressTwice(s: any, sel: string) {
  const el = vis(s, sel);
  await el.waitFor({ timeout: 15000 });
  if (s.surface === "phone") { await el.tap().catch(() => undefined); await el.tap({ timeout: 300 }).catch(() => undefined); }
  else await el.dblclick().catch(() => undefined);
}
const textOf = async (s: any, sel: string) => ((await vis(s, sel).innerText().catch(() => "")) as string).replace(/\s+/g, " ").trim();
const dollars = (text: string): number[] => [...text.matchAll(/(-|−)?\$\s?([0-9][0-9,]*(?:\.[0-9]+)?)([kKmM])?/g)]
  .map((m) => (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, "")) * (m[3] ? (/[kK]/.test(m[3]) ? 1e3 : 1e6) : 1));
async function showsAmount(s: any, sel: string, want: number, tol = 0.5, ms = 12000): Promise<{ ok: boolean; text: string }> {
  const until = Date.now() + ms;
  let text = "";
  for (;;) {
    text = await textOf(s, sel);
    if (dollars(text).some((n) => Math.abs(n - want) <= tol)) return { ok: true, text };
    if (Date.now() > until) return { ok: false, text };
    await sleep(400);
  }
}
async function snapshot(ctx: Ctx) {
  await settleAsAnotherDevice();
  const f = must(await ctx.api("GET", "/dashboard-enhanced"), "dashboard-enhanced").financeSnapshot;
  if (!f || typeof f.totalMonthlySpend !== "number" || typeof f.monthlyIncome !== "number") throw new Error("financeSnapshot has no spending / income totals");
  return f;
}
function watchReloads(s: any) {
  let n = 0;
  const on = () => { n++; };
  s.page.on("load", on);
  return { count: () => n, stop: () => s.page.off("load", on) };
}
function endSurface(ctx: Ctx, s: any, L: (x: string) => string, reloads: { count: () => number; stop: () => void }, over: string) {
  ctx.check("screen", reloads.count() === 0, L("none of this reloaded the page"), `${reloads.count()} reload(s)`);
  reloads.stop();
  ctx.check("screen", over === "", L("nothing is wider than the screen"), over);
  const problems = s.problems();
  ctx.check("screen", problems.length === 0, L("no script error and no 5xx along the way"), problems.join("; "));
}
/** Close whatever dialog is open without saving. */
async function closeDialog(s: any) {
  // Escape can be taken by an open toast first, so press until no dialog is left
  for (let i = 0; i < 4; i++) {
    const open = s.page.locator('[role="dialog"]').locator("visible=true").first();
    if (!(await open.isVisible().catch(() => false))) return;
    await s.page.keyboard.press("Escape");
    await sleep(400);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
scenario({
  id: "ui-gaps-b.statement-import",
  title: "A pasted statement imports exactly its rows (identical charges included), Finance follows without a reload, and Undo (two taps) removes every row it made",
  area: "Finance",
  browser: true,
  covers: ["bankLedger.create.ui", "bankLedger.cancel.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const month = ctx.today.slice(0, 7);
    const lastDay = Number(ctx.today.slice(8, 10));
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const reloads = watchReloads(s);
      const who = `${ctx.tag} ${s.surface}`;
      const day = (n: number) => `${month}-${String(Math.min(Math.max(1, n), lastDay)).padStart(2, "0")}`;
      // The statement. Two coffees at the same café on the same day for the same
      // amount are two charges (I14: never folded because of what they say); a
      // transfer between own accounts is neither spending nor income.
      const coffee = { amount: ctx.int(310, 690) / 100, date: day(ctx.int(1, lastDay)) };
      const grocery = { amount: ctx.int(2000, 9000) / 100, date: day(ctx.int(1, lastDay)) };
      const pay = { amount: ctx.int(30000, 90000) / 100, date: day(ctx.int(1, lastDay)) };
      const statement = {
        version: "1.0", base_currency: "USD",
        transactions: [
          { unique_id: `${who}-1`, date: coffee.date, amount: coffee.amount, merchant: `${who} Corner Cafe`, category: "food", type: "expense" },
          { unique_id: `${who}-2`, date: coffee.date, amount: coffee.amount, merchant: `${who} Corner Cafe`, category: "food", type: "expense" },
          { unique_id: `${who}-3`, date: grocery.date, amount: grocery.amount, merchant: `${who} Green Grocer`, category: "groceries", type: "expense" },
          { unique_id: `${who}-4`, date: pay.date, amount: pay.amount, merchant: `${who} Payroll`, category: "salary", type: "income" },
          { unique_id: `${who}-5`, date: pay.date, amount: 250, merchant: `${who} To savings`, category: "transfer", type: "transfer" },
        ],
      };
      const expectSpend = O.cents(coffee.amount * 2 + grocery.amount);
      const expenseQ = `description=ilike.*${enc(who)}*&deleted_at=is.null`;
      const incomeQ = `description=ilike.*${enc(who)}*&deleted_at=is.null`;
      ctx.step(L(`statement: 2 × ${coffee.amount} café on ${coffee.date}, ${grocery.amount} grocer on ${grocery.date}, income ${pay.amount} on ${pay.date}, one transfer of 250`));
      const snap0 = await snapshot(ctx);
      const exp0 = (await ctx.db.rows("expenses", expenseQ)).length;
      const inc0 = (await ctx.db.rows("incomes", incomeQ)).length;
      const imports0 = await ctx.db.count("finance_imports", "id=not.is.null").catch(() => -1);

      // 1. open the import from Settings, paste, preview, then CLOSE: nothing is written
      await goto(s, "/settings", "");
      await s.press(t("btn-open-chatgpt-import"));
      await s.page.waitForSelector(t("dialog-chatgpt-import"), { timeout: 15000 });
      const next = vis(s, t("btn-import-next-paste"));
      await s.page.waitForFunction((sel: string) => !(document.querySelector(sel) as HTMLButtonElement | null)?.disabled, t("btn-import-next-paste"), { timeout: 15000 });
      await tapIt(s, next);
      await vis(s, t("textarea-import-paste")).fill(JSON.stringify(statement));
      await s.press(t("btn-import-validate"));
      const reviewed = await seen(vis(s, t("import-review")), 15000);
      ctx.check("action", reviewed, L("the pasted statement is validated and previewed (no AI needed)"));
      const reviewText = await textOf(s, t("import-review"));
      ctx.check("screen", /\b4\b\s*New/i.test(reviewText) && /\b1\b\s*Skipped/i.test(reviewText), L("the preview counts 4 new and 1 skipped (the transfer)"), reviewText.slice(0, 200));
      await closeDialog(s);
      await sleep(1500);
      ctx.same("db", (await ctx.db.rows("expenses", expenseQ)).length - exp0, 0, L("closing the dialog at the preview writes no expense"));
      ctx.same("db", (await ctx.db.rows("incomes", incomeQ)).length - inc0, 0, L("…and no income"));
      if (imports0 >= 0) ctx.same("db", await ctx.db.count("finance_imports", "id=not.is.null"), imports0, L("…and no import batch"));

      // 2. a failed commit (the request is dropped once): nothing half-written, no success shown
      await s.press(t("btn-open-chatgpt-import"));
      await s.page.waitForFunction((sel: string) => !(document.querySelector(sel) as HTMLButtonElement | null)?.disabled, t("btn-import-next-paste"), { timeout: 15000 });
      await tapIt(s, vis(s, t("btn-import-next-paste")));
      await vis(s, t("textarea-import-paste")).fill(JSON.stringify(statement));
      await s.press(t("btn-import-validate"));
      await vis(s, t("import-review")).waitFor({ timeout: 15000 });
      let dropped = 0;
      await s.page.route("**/api/finance-import/commit", (route: any) => { dropped++; return route.abort("failed"); });
      await s.press(t("btn-import-commit"));
      await sleep(2500);
      await s.page.unroute("**/api/finance-import/commit");
      ctx.check("action", dropped === 1, L("the first commit request was dropped (simulated network failure)"), `${dropped}`);
      ctx.same("db", (await ctx.db.rows("expenses", expenseQ)).length - exp0, 0, L("a failed commit leaves no expense behind"));
      const stillReview = await vis(s, t("btn-import-commit")).isVisible().catch(() => false);
      const doneShown = await s.page.getByText(/Imported into/i).first().isVisible().catch(() => false);
      ctx.check("screen", stillReview && !doneShown, L("after the failure the dialog stays on the review with its Import button — no success is shown"));

      // 3. commit for real, pressed twice as fast as a hand can: one import
      const commits: any[] = [];
      const onResp = async (r: any) => {
        if (r.url().includes("/api/finance-import/commit") && r.request().method() === "POST") commits.push(await r.json().catch(() => null));
      };
      s.page.on("response", onResp);
      await pressTwice(s, t("btn-import-commit"));
      const expRows = await waitRows(ctx, "expenses", expenseQ, (n) => n - exp0 >= 3, 15000);
      await sleep(2000);
      s.page.off("response", onResp);
      const batchIds = commits.filter((c) => c?.batchId).map((c) => c.batchId);
      const batchId: string | undefined = commits.find((c) => c?.ok && c?.summary?.created > 0)?.batchId ?? batchIds[0];
      const settledExp = (await ctx.db.rows("expenses", `${expenseQ}&order=amount.asc`));
      const settledInc = await ctx.db.rows("incomes", incomeQ);
      for (const r of settledExp) ctx.cleanup(() => ctx.api("DELETE", `/expenses/${r.id}`));
      for (const r of settledInc) ctx.cleanup(() => ctx.api("DELETE", `/incomes/${r.id}`));
      ctx.check("action", !!batchId, L("the import was committed"), JSON.stringify(commits).slice(0, 300));
      if (batchId) ctx.cleanup(() => ctx.api("POST", `/finance-import/${batchId}/undo`));
      const doneText = await textOf(s, t("dialog-chatgpt-import"));
      ctx.check("screen", /Imported into/i.test(doneText) && /4 added/.test(doneText), L("the dialog says 4 were added"), doneText.slice(0, 200));

      // the stored rows match the statement exactly
      const want = [
        { amount: coffee.amount, date: coffee.date, vendor: `${who} Corner Cafe` },
        { amount: coffee.amount, date: coffee.date, vendor: `${who} Corner Cafe` },
        { amount: grocery.amount, date: grocery.date, vendor: `${who} Green Grocer` },
      ].sort((a, b) => a.amount - b.amount);
      const got = settledExp.map((r: any) => ({ amount: Number(r.amount), date: r.date, vendor: r.vendor ?? r.description }));
      const okRows = ctx.check("db", got.length === 3 && want.every((w, i) => Math.abs(got[i].amount - w.amount) < 0.005 && got[i].date === w.date && got[i].vendor === w.vendor),
        L("exactly three expense rows: both identical café charges and the grocer, at their amounts and dates"), JSON.stringify(got));
      if (!okRows && got.length === 2) ctx.finding({ severity: "bug", title: "The statement import folds two identical charges in one statement into one", detail: `${s.surface}: two transactions with different unique_ids, the same day, merchant and amount, stored as one expense (server/finance-import.ts planImport's in-payload content hash) — I14` });
      ctx.check("db", settledExp.every((r: any) => (r.tags ?? []).includes(`import:${batchId}`)), L("each expense carries its import batch (so Undo can find it)"), JSON.stringify(settledExp.map((r: any) => r.tags)));
      ctx.check("db", settledInc.length === 1 && Math.abs(Number(settledInc[0].amount) - pay.amount) < 0.005 && settledInc[0].date === pay.date,
        L(`one income row of ${pay.amount} dated ${pay.date}`), JSON.stringify(settledInc.map((r: any) => [r.amount, r.date])));
      ctx.same("db", (await ctx.db.rows("expenses", `description=ilike.*${enc(`${who} To savings`)}*`)).length + (await ctx.db.rows("incomes", `description=ilike.*${enc(`${who} To savings`)}*`)).length, 0, L("the transfer was written as neither spending nor income"));
      ctx.step(L(`commit answers: ${JSON.stringify(commits.map((c) => [c?.ok, c?.summary?.created, c?.error]))}`));
      if (imports0 >= 0) ctx.same("db", (await ctx.db.count("finance_imports", "id=not.is.null")) - imports0, 1, L("a double press of Import made one import batch"));
      else ctx.same("action", batchIds.length, 1, L("a double press of Import made one import batch"));
      if (batchId) {
        const batch = await ctx.db.row("finance_imports", batchId).catch(() => null);
        if (batch) {
          const cr = batch.created_records ?? {};
          ctx.check("db", batch.status === "committed" && (cr.expenses ?? []).length === settledExp.length && (cr.incomes ?? []).length === 1,
            L("the import batch row lists every record it made"), JSON.stringify({ status: batch.status, cr }).slice(0, 300));
        }
      }

      // the dependent figures, against our own sum
      const snap1 = await snapshot(ctx);
      ctx.near("derived", O.cents(snap1.totalMonthlySpend - snap0.totalMonthlySpend), expectSpend, L(`this month's spending rose by ${expectSpend} (2 × ${coffee.amount} + ${grocery.amount})`));
      ctx.near("derived", O.cents(snap1.monthlyIncome - snap0.monthlyIncome), pay.amount, L(`this month's income rose by ${pay.amount}`));

      // Finance, reached inside the app, shows it without a reload
      await vis(s, t("dialog-chatgpt-import")).getByRole("button", { name: /^Done$/ }).click().catch(() => undefined);
      await goto(s, "/finance", "page-finance");
      const spendTile = await showsAmount(s, t("money-spend"), snap1.totalMonthlySpend, 1);
      ctx.check("screen", spendTile.ok, L(`Finance's Spend tile shows ${snap1.totalMonthlySpend} without a reload`), spendTile.text.slice(0, 120));
      const incomeTile = await showsAmount(s, t("money-income"), snap1.monthlyIncome, 1);
      ctx.check("screen", incomeTile.ok, L(`Finance's Income tile shows ${snap1.monthlyIncome}`), incomeTile.text.slice(0, 120));
      const listed = await Promise.all(settledExp.map((r: any) => s.page.locator(t(`expense-${r.id}`)).first().waitFor({ state: "attached", timeout: 12000 }).then(() => true).catch(() => false)));
      ctx.check("screen", listed.length === 3 && listed.every(Boolean), L("Finance lists each imported expense"), JSON.stringify(listed));

      // 4. Undo from the import history: one tap only arms it; the second runs it
      await goto(s, "/settings", "");
      const undoSel = t(`btn-import-undo-${batchId}`);
      const hasUndo = await seen(vis(s, undoSel), 15000);
      ctx.check("screen", hasUndo, L("the import history lists this import with an Undo button"));
      if (hasUndo) {
        await tapIt(s, vis(s, undoSel));
        await sleep(1500);
        ctx.same("db", (await ctx.db.rows("expenses", expenseQ)).length, settledExp.length, L("one tap on Undo removes nothing (Rule 8: it arms the button)"));
        await tapIt(s, vis(s, undoSel));
        const left = await waitRows(ctx, "expenses", expenseQ, (n) => n === exp0, 15000);
        ctx.same("db", left.length - exp0, 0, L("the second tap removes every expense the import made"));
        const leftInc = await waitRows(ctx, "incomes", incomeQ, (n) => n === inc0, 10000);
        ctx.same("db", leftInc.length - inc0, 0, L("…and its income"));
        if (batchId) {
          const batch = await ctx.db.row("finance_imports", batchId).catch(() => null);
          if (batch) ctx.check("db", batch.status === "undone" && !!batch.undone_at, L("the batch is stored as undone"), JSON.stringify({ status: batch?.status, undone: batch?.undone_at }));
        }
        const snap2 = await snapshot(ctx);
        ctx.near("derived", O.cents(snap2.totalMonthlySpend - snap0.totalMonthlySpend), 0, L("this month's spending is back where it started"));
        ctx.near("derived", O.cents(snap2.monthlyIncome - snap0.monthlyIncome), 0, L("this month's income is back where it started"));
        const undone = await seen(s.page.locator(t(`import-history-${batchId}`)).getByText(/Undone/).first(), 10000);
        ctx.check("screen", undone, L("the history row now reads Undone"));
        await goto(s, "/finance", "page-finance");
        const spendBack = await showsAmount(s, t("money-spend"), snap2.totalMonthlySpend, 1);
        ctx.check("screen", spendBack.ok, L(`Finance's Spend tile is back to ${snap2.totalMonthlySpend} without a reload`), spendBack.text.slice(0, 120));
        const stillListed = await s.page.locator(t(`expense-${settledExp[0]?.id}`)).first().isVisible().catch(() => false);
        ctx.check("screen", !stillListed, L("Finance no longer lists the imported expenses"));
      }
      endSurface(ctx, s, L, reloads, await s.overflow());
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
scenario({
  id: "ui-gaps-b.upload-review-confirm",
  title: "An upload's review (reached from Chat): Skip All and a failed confirm write nothing; Confirm writes exactly the ticked fields onto the chosen profile, once, and the profile shows them without a reload",
  area: "Documents",
  browser: true,
  covers: ["chat.complete.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ig-review-"));
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const reloads = watchReloads(s);
      const mileage = ctx.int(60000, 99000);
      const startMileage = ctx.int(20000, 50000);
      const car = must(await ctx.api("POST", "/profiles", { type: "vehicle", type_key: "vehicle", name: `${ctx.tag} ${s.surface} Review Car`, fields: { make: "Honda", color: "Blue", mileage: startMileage } }), "car");
      ctx.cleanup(() => ctx.api("DELETE", `/profiles/${car.id}`));
      // the file the person attaches, and the document already on record for it
      const bytes = `Oil change receipt ${ctx.tag} ${s.surface}\nOdometer ${mileage}\n`;
      const file = path.join(dir, `receipt-${s.surface}.txt`);
      fs.writeFileSync(file, bytes);
      const hash = `sha256:${createHash("sha256").update(Buffer.from(bytes).toString("base64")).digest("hex").slice(0, 32)}`;
      const doc = must(await ctx.api("POST", "/documents", {
        name: `${ctx.tag} ${s.surface} oil change receipt`, type: "vehicle_service_receipt", mimeType: "text/plain", tags: [hash],
        extractedData: { currentMileage: mileage, serviceDate: O.addDays(ctx.today, -3), oilType: "0W-20 synthetic", shopName: "Corner Garage" },
      }), "document");
      ctx.cleanup(() => ctx.api("POST", `/documents/${doc.id}/purge`));
      const carBefore = await ctx.db.row("profiles", car.id);
      const events0 = await ctx.db.count("events", "deleted_at=is.null");
      const trackers0 = await ctx.db.count("trackers", "id=not.is.null");

      const openReview = async () => {
        await goto(s, "/chat", "page-chat");
        await s.page.setInputFiles(t("input-file"), file);
        await vis(s, t("attachment-panel")).waitFor({ timeout: 15000 });
        await s.press(t("button-send-attachment"));
        await s.page.waitForSelector(t("page-document-review"), { timeout: 30000 });
        await vis(s, t("btn-save-selected")).waitFor({ timeout: 15000 });
      };
      const carUnchanged = async (what: string) => {
        const now = await ctx.db.row("profiles", car.id);
        ctx.same("db", now.fields, carBefore.fields, L(what));
      };

      // 1. opening the review writes nothing; Skip All writes nothing
      ctx.step(L(`#/chat: attach "${path.basename(file)}", press "Extract text & save" → the review opens`));
      await openReview();
      ctx.check("action", true, L("attaching the file in Chat opens its review"));
      await carUnchanged("opening the review changes nothing on the car");
      await s.press(t("btn-save-document-only"));
      await sleep(1500);
      await carUnchanged("Skip All writes nothing to the car");
      ctx.same("db", await ctx.db.count("events", "deleted_at=is.null"), events0, L("…and makes no calendar event"));

      // 2. pick the car, keep only mileage and oil type, leave every suggested action off
      await openReview();
      await vis(s, t("select-review-profile")).selectOption(car.id);
      // The redesigned review (DI4/DI5, owner 2026-12-01) keeps every row "Saved
      // with document" by default; a row goes onto a record through its
      // Destination menu. This step used to set the unwanted rows to "skip"
      // and rely on the rest landing on the car, which was the older review's
      // default. Brought in line (I13): mileage and oil type are SENT to the
      // car, shop name and service date are left with the document.
      const sendToRecord = async (rowId: string) => {
        const sel = vis(s, t(`review-destination-${rowId}`));
        await sel.waitFor({ timeout: 15000 });
        const offered: string[] = await sel.locator("option").evaluateAll((os: any[]) => os.map((o) => o.value));
        const pick = ["entity_field", "profile", "entity_record", "structured_append"].find((v) => offered.includes(v));
        if (!pick) throw new Error(`the row ${rowId} offers no record destination (${offered.join(", ")})`);
        await sel.selectOption(pick);
      };
      for (const row of ["field-currentmileage", "field-oiltype"]) await sendToRecord(row);
      for (const box of await s.page.locator('[data-testid^="suggested-action-check-"]').all()) {
        if ((await box.getAttribute("data-state")) === "checked" && !(await box.getAttribute("data-testid"))?.includes("act-attach-")) await tapIt(s, box).catch(() => undefined);
      }
      const summary = await textOf(s, t("review-selected-summary"));
      ctx.step(L(`review summary before confirming: "${summary}"`));

      // 3. a failed confirm (dropped once): nothing written, no success, still on the review
      let dropped = 0;
      await s.page.route("**/api/chat/confirm-extraction", (route: any) => { dropped++; return route.abort("failed"); });
      await s.press(t("btn-save-selected"));
      await sleep(2500);
      await s.page.unroute("**/api/chat/confirm-extraction");
      ctx.check("action", dropped === 1, L("the first confirm request was dropped (simulated network failure)"), `${dropped}`);
      await carUnchanged("a failed confirm writes nothing to the car");
      const stillOnReview = await vis(s, t("btn-save-selected")).isVisible().catch(() => false);
      ctx.check("screen", stillOnReview && !(await s.page.getByText("Extraction confirmed").first().isVisible().catch(() => false)), L("after the failure the review is still open and no success is shown"));

      // 4. confirm, pressed twice
      let confirms = 0;
      const onReq = (r: any) => { if (r.url().includes("/api/chat/confirm-extraction") && r.method() === "POST") confirms++; };
      s.page.on("request", onReq);
      await pressTwice(s, t("btn-save-selected"));
      const left = await s.page.waitForFunction((id: string) => window.location.hash.startsWith(`#/documents/${id}`) && !window.location.hash.includes("/review"), doc.id, { timeout: 20000 }).then(() => true).catch(() => false);
      await sleep(1500);
      s.page.off("request", onReq);
      ctx.check("action", left, L("confirming lands on the document"));
      ctx.same("action", confirms, 1, L("a double press of Confirm All sends one confirmation"));

      const after = (await ctx.db.row("profiles", car.id)).fields ?? {};
      ctx.same("db", Number(after.mileage), mileage, L("the ticked mileage replaced the stored one under its canonical key"));
      ctx.check("db", !("currentMileage" in after), L("no second spelling of mileage was added"), Object.keys(after).join(","));
      ctx.same("db", after.oilType, "0W-20 synthetic", L("the ticked oil type is stored"));
      ctx.check("db", !("shopName" in after) && !("serviceDate" in after), L("the skipped fields were not written"), Object.keys(after).join(","));
      ctx.check("db", after.make === "Honda" && after.color === "Blue", L("the car's other fields did not move"), JSON.stringify({ make: after.make, color: after.color }));
      const hist = (after._mileageHistory ?? []) as any[];
      ctx.check("db", hist.length === 1 && Number(hist[0]?.value) === startMileage, L(`the replaced mileage (${startMileage}) is kept once in its history`), JSON.stringify(hist));
      const prov = JSON.stringify(after._docFields ?? {});
      ctx.check("derived", prov.includes(doc.id) && /"mileage":\s*\d/.test(prov) && !/shopName|serviceDate/.test(prov), L("the provenance names the document as the source of exactly the written fields"), prov.slice(0, 200));
      const docRow = await ctx.db.row("documents", doc.id);
      ctx.check("db", (docRow?.linked_profiles ?? docRow?.linkedProfiles ?? []).includes(car.id), L("the document is linked to the chosen car"), JSON.stringify(docRow?.linked_profiles));
      ctx.same("db", await ctx.db.count("events", "deleted_at=is.null"), events0, L("no calendar event was made (its action was left off)"));
      ctx.same("db", await ctx.db.count("trackers", "id=not.is.null"), trackers0, L("no tracker was made"));

      // 5. the car's page shows the new mileage, reached inside the app
      await goto(s, `/profiles/${car.id}`, "");
      const shown = await seen(s.page.getByText(new RegExp(`${mileage.toLocaleString("en-US")}|${mileage}`)).locator("visible=true").first(), 15000);
      ctx.check("screen", shown, L(`the car's page shows ${mileage.toLocaleString("en-US")} without a reload`));
      endSurface(ctx, s, L, reloads, await s.overflow());
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// bankLedger.edit.ui — the connected-bank section of Finance
// (components/finance/ConnectedFinance.tsx; PATCH /api/finance/accounts/:id,
// PATCH /api/finance/transactions/:id).
//
// The section renders NOTHING unless the server has Stripe keys
// (`GET /api/finance/connections` answers `configured: false` and the component
// returns null — opt-in by design), and the rows normally come from a Stripe
// sync. Nothing on this screen calls Stripe: a server started with TEST keys
// (any sk_test_… / pk_test_… value) over the isolated database shows rows
// seeded straight into it. The isolated stack's app does not carry such keys,
// so this scenario is registered only when the run says the app it drives
// does (INTEGRITY_FINANCE_CONNECTED=1) and the database is this machine's.
const SERVICE_KEY = process.env.ISOLATED_SERVICE_KEY || "";
const SB_REST = `${(process.env.SMOKE_SB_URL || "").replace(/\/$/, "")}/rest/v1`;
async function service(method: string, pathQ: string, body?: any): Promise<any> {
  const { response: r } = await fetchWithRateLimitRetry(`${SB_REST}/${pathQ}`, {
    method,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`service ${method} ${pathQ}: ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const minorTotal = (m: Record<string, number> | undefined) => Object.values(m ?? {}).reduce((a, b) => a + Number(b || 0), 0);

scenario({
  id: "ui-gaps-b.connected-bank-edit",
  requiresEnv: ["INTEGRITY_FINANCE_CONNECTED"],
  title: "Connected bank data (mouse and touch): an account's net-worth switch and a transaction's transfer mark are stored as the person's correction, move the figures, show on the open dialog, and a failed save writes nothing",
  area: "Finance",
  browser: true,
  isolatedOnly: true,
  covers: ["bankLedger.edit.ui", "bankLedger.archive.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    if (!SERVICE_KEY) throw new Error("seeding connected rows needs ISOLATED_SERVICE_KEY (the isolated stack)");
    const cfg = must(await ctx.api("GET", "/finance/config"), "finance config");
    if (!cfg?.configured) throw new Error("the app under test has no Stripe keys: the connected section renders nothing (start it with test keys, see the comment above)");
    const uid = SMOKE_USER_ID; // the account's auth id (ctx.self is its self PROFILE)
    const month = ctx.today.slice(0, 7);
    const range = `startDate=${month}-01&endDate=${ctx.today}`;
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const bank = `${ctx.tag} ${s.surface} Bank`;
      const balance = ctx.int(100000, 900000);           // minor units
      const coffee = ctx.int(300, 1500);
      const grocer = ctx.int(2000, 9000);
      const conn = (await service("POST", "financial_connections", { user_id: uid, stripe_account_holder_id: `ah_${ctx.tag}_${s.surface}`, institution_name: bank, connection_status: "active", last_successful_sync_at: new Date().toISOString() }))[0];
      ctx.cleanup(() => service("DELETE", `financial_connections?id=eq.${conn.id}`));
      const acct = (await service("POST", "financial_accounts", { user_id: uid, financial_connection_id: conn.id, stripe_financial_connections_account_id: `fca_${ctx.tag}_${s.surface}`, institution_name: bank, account_name: `${ctx.tag} Checking`, account_category: "cash", account_subcategory: "checking", account_type: "checking", last_four: "4321", current_balance: balance, balance_as_of: new Date().toISOString() }))[0];
      ctx.cleanup(() => service("DELETE", `financial_accounts?id=eq.${acct.id}`));
      const day = (n: number) => `${month}-${String(Math.min(n, Number(ctx.today.slice(8, 10)))).padStart(2, "0")}`;
      const txns = await service("POST", "financial_transactions", [
        { user_id: uid, financial_account_id: acct.id, stripe_transaction_id: `fct_${ctx.tag}_${s.surface}_1`, transaction_date: day(1), description: "COFFEE", merchant_name: `${ctx.tag} Coffee`, amount: -coffee, category: "food", is_expense: true },
        { user_id: uid, financial_account_id: acct.id, stripe_transaction_id: `fct_${ctx.tag}_${s.surface}_2`, transaction_date: day(2), description: "GROCER", merchant_name: `${ctx.tag} Grocer`, amount: -grocer, category: "food", is_expense: true },
      ]);
      const txn = txns[0];
      ctx.cleanup(() => service("DELETE", `financial_transaction_overrides?financial_transaction_id=in.(${txns.map((x: any) => x.id).join(",")})`).then(() => service("DELETE", `financial_transactions?financial_account_id=eq.${acct.id}`)));
      ctx.step(L(`seeded ${bank}: checking ${balance / 100}, coffee ${coffee / 100}, grocer ${grocer / 100}`));
      // The rows above were written straight into the database, behind the
      // app: no request of the app's made them, so a page that already holds
      // the connected figures (this surface was on Finance in an earlier
      // scenario) has nothing telling it to read again, and showed the OTHER
      // surface's bank (CI, 2026-12-02; alone, the scenario passed). The page is
      // loaded afresh once, BEFORE the no-reload watch starts: everything this
      // scenario checks after that is a change made through the app.
      await s.page.reload();
      await s.page.waitForSelector("main", { timeout: 30000 });
      const reloads = watchReloads(s);

      const sum0 = must(await ctx.api("GET", `/finance/summary?${range}`), "summary");
      const nw0 = minorTotal(sum0.netWorth?.netWorth);
      const out0 = minorTotal(must(await ctx.api("GET", `/finance/cashflow?${range}`), "cashflow").outflows);

      // ── the account: opening it writes nothing; the switch is stored and moves net worth
      await goto(s, "/finance", "page-finance");
      await vis(s, t("connected-finance")).waitFor({ timeout: 20000 });
      const nwCard0 = await showsAmount(s, t("connected-net-worth"), nw0 / 100, 0.005);
      ctx.check("screen", nwCard0.ok, L(`the connected net worth reads ${nw0 / 100}`), nwCard0.text.slice(0, 120));
      let patches = 0;
      const onReq = (r: any) => { if (/\/api\/finance\/(accounts|transactions)\//.test(r.url()) && r.method() === "PATCH") patches++; };
      s.page.on("request", onReq);
      await s.press(t(`account-row-${acct.id}`));
      const sw = vis(s, t("switch-detail-networth"));
      await sw.waitFor({ timeout: 10000 });
      await closeDialog(s);
      ctx.same("action", patches, 0, L("opening and closing the account writes nothing"));

      // a failed save (dropped once): nothing stored, the switch not shown as changed
      await s.press(t(`account-row-${acct.id}`));
      await s.page.route(`**/api/finance/accounts/${acct.id}`, (route: any) => route.abort("failed"));
      await tapIt(s, vis(s, t("switch-detail-networth")));
      await sleep(2000);
      await s.page.unroute(`**/api/finance/accounts/${acct.id}`);
      ctx.same("db", (await service("GET", `financial_accounts?id=eq.${acct.id}&select=include_in_net_worth`))[0].include_in_net_worth, true, L("a failed save leaves the account in net worth"));
      ctx.same("screen", await vis(s, t("switch-detail-networth")).getAttribute("data-state"), "checked", L("…and the switch still reads on"));

      await tapIt(s, vis(s, t("switch-detail-networth")));
      let stored = true;
      for (let i = 0; i < 20 && stored; i++) { stored = (await service("GET", `financial_accounts?id=eq.${acct.id}&select=include_in_net_worth`))[0].include_in_net_worth; if (stored) await sleep(400); }
      ctx.same("db", stored, false, L("switching it off stores include_in_net_worth = false on the account row"));
      const swState = await seen(s.page.locator(`${t("switch-detail-networth")}[data-state="unchecked"]`).first(), 8000);
      ctx.check("screen", swState, L("the open dialog shows the switch off (the stored row, not the row as tapped)"));
      const sum1 = must(await ctx.api("GET", `/finance/summary?${range}`), "summary");
      ctx.near("derived", (nw0 - minorTotal(sum1.netWorth?.netWorth)) / 100, balance / 100, L(`connected net worth fell by the account's balance (${balance / 100})`));
      await closeDialog(s);
      const nwCard1 = await showsAmount(s, t("connected-net-worth"), minorTotal(sum1.netWorth?.netWorth) / 100, 0.005);
      ctx.check("screen", nwCard1.ok, L(`the net worth card follows without a reload (${minorTotal(sum1.netWorth?.netWorth) / 100})`), nwCard1.text.slice(0, 120));
      // and back on, from the same open dialog
      await s.press(t(`account-row-${acct.id}`));
      await tapIt(s, vis(s, t("switch-detail-networth")));
      for (let i = 0; i < 20 && !stored; i++) { stored = (await service("GET", `financial_accounts?id=eq.${acct.id}&select=include_in_net_worth`))[0].include_in_net_worth; if (!stored) await sleep(400); }
      ctx.same("db", stored, true, L("switching it back on stores true"));
      ctx.near("derived", minorTotal(must(await ctx.api("GET", `/finance/summary?${range}`), "summary").netWorth?.netWorth) / 100, nw0 / 100, L("net worth is back where it started"));
      await closeDialog(s);

      // ── a transaction: marked as a transfer it is the person's correction, never the bank's row
      await s.press(t("tab-connected-transactions"));
      await s.press(t(`txn-row-${txn.id}`));
      await vis(s, t("toggle-transfer")).waitFor({ timeout: 10000 });
      await tapIt(s, vis(s, t("toggle-transfer")));
      const ov = await waitRows(ctx, "financial_transaction_overrides", `financial_transaction_id=eq.${txn.id}&is_transfer=eq.true`, (n) => n >= 1, 10000);
      ctx.same("db", ov.length, 1, L("the transfer mark is stored as ONE correction row for the transaction"));
      ctx.same("db", (await service("GET", `financial_transactions?id=eq.${txn.id}&select=is_transfer`))[0].is_transfer, false, L("the bank's own row is not written (a later sync cannot undo the correction)"));
      const tState = await seen(s.page.locator(`${t("toggle-transfer")}[data-state="checked"]`).first(), 8000);
      ctx.check("screen", tState, L("the open panel shows the transfer switch on"));
      const out1 = minorTotal(must(await ctx.api("GET", `/finance/cashflow?${range}`), "cashflow").outflows);
      ctx.near("derived", (out0 - out1) / 100, coffee / 100, L(`this month's outflow fell by the coffee (${coffee / 100}): a transfer is not spending`));
      // the note: typed, saved when the box is left
      const note = `${ctx.tag} reimbursed`;
      await vis(s, t("input-txn-note")).fill(note);
      await vis(s, t("select-txn-detail-category")).focus().catch(() => undefined);
      await s.page.locator(t("txn-detail-panel")).first().click({ position: { x: 5, y: 5 } }).catch(() => undefined);
      const noted = await waitRows(ctx, "financial_transaction_overrides", `financial_transaction_id=eq.${txn.id}&note=eq.${enc(note)}`, (n) => n === 1, 10000);
      ctx.same("db", noted.length, 1, L("the note is stored on the same correction row"));
      ctx.same("db", await ctx.db.count("financial_transaction_overrides", `financial_transaction_id=eq.${txn.id}`).catch(async () => (await service("GET", `financial_transaction_overrides?financial_transaction_id=eq.${txn.id}&select=id`)).length), 1, L("…still one correction row"));
      // back off from the open panel
      await tapIt(s, vis(s, t("toggle-transfer")));
      const back = await waitRows(ctx, "financial_transaction_overrides", `financial_transaction_id=eq.${txn.id}&is_transfer=eq.false`, (n) => n === 1, 10000);
      ctx.same("db", back.length, 1, L("turning the mark off again from the open panel is stored"));
      ctx.near("derived", minorTotal(must(await ctx.api("GET", `/finance/cashflow?${range}`), "cashflow").outflows) / 100, out0 / 100, L("this month's outflow is back where it started"));
      await closeDialog(s);
      await s.press(t("tab-connected-cashflow"));
      const outTile = await showsAmount(s, t("cashflow-outflow"), out0 / 100, 0.005);
      ctx.check("screen", outTile.ok, L(`Cash flow's outflow reads ${out0 / 100} without a reload`), outTile.text.slice(0, 120));
      s.page.off("request", onReq);

      // ── disconnect it from Settings (keeping the data): Cancel writes nothing;
      // confirming marks the connection and its account disconnected
      await goto(s, "/settings", "");
      await vis(s, t(`btn-disconnect-${conn.id}`)).waitFor({ timeout: 20000 });
      await tapIt(s, vis(s, t(`btn-disconnect-${conn.id}`)));
      await tapIt(s, vis(s, t("btn-disconnect-cancel")));
      await sleep(800);
      const c0 = (await service("GET", `financial_connections?id=eq.${conn.id}&select=connection_status`))[0];
      ctx.same("db", c0?.connection_status, "active", L("Cancel on Disconnect writes nothing"));
      await tapIt(s, vis(s, t(`btn-disconnect-${conn.id}`)));
      await tapIt(s, vis(s, t("btn-disconnect-confirm")));
      let c1: any = null;
      for (let i = 0; i < 20; i++) { c1 = (await service("GET", `financial_connections?id=eq.${conn.id}&select=connection_status,disconnected_at`))[0]; if (c1?.connection_status === "disconnected") break; await sleep(500); }
      ctx.check("db", c1?.connection_status === "disconnected" && !!c1?.disconnected_at, L("Disconnect stores the connection as disconnected, with when"), JSON.stringify(c1));
      const a1 = (await service("GET", `financial_accounts?id=eq.${acct.id}&select=status`))[0];
      ctx.same("db", a1?.status, "disconnected", L("its account is marked disconnected and kept (no data deleted)"));
      const listed = must(await ctx.api("GET", "/finance/connections"), "connections");
      const mine = (listed?.connections ?? listed ?? []).find?.((x: any) => x.id === conn.id);
      ctx.check("derived", !mine || mine.connectionStatus === "disconnected", L("the app reports it disconnected"), JSON.stringify(mine ?? null).slice(0, 160));
      // Read as a person would see it: the card follows within a few seconds of
      // the confirm (it re-reads the connections). One instant read raced that
      // re-read and failed or passed by timing.
      const goneNow = async () => await s.page.locator(t(`btn-disconnect-${conn.id}`)).locator("visible=true").count().then((n: number) => n === 0).catch(() => false)
        || await s.page.locator(t(`finance-connection-${conn.id}`)).innerText().then((x: string) => /disconnect/i.test(x)).catch(() => false);
      let gone = false;
      for (let i = 0; i < 16 && !(gone = await goneNow()); i++) await sleep(500);
      ctx.check("screen", gone, L("the Settings card no longer offers it as connected, without a reload"));
      endSurface(ctx, s, L, reloads, await s.overflow());
    }
  },
});
