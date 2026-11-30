// Live check: AI Reflection on a journal entry (rule J9), end to end, on the
// DEPLOYED app with the smoke account. It takes the account's gate lock and
// removes what it made.
//
//   write an entry → no reflection saved (opening asks nothing) → ask for one
//   (the real model) → every section, "What You Might Need to Hear" included,
//   the entry unchanged → read it back (saved, same fingerprint) → change the
//   entry (the saved one is now stale, not re-made) → delete it → none →
//   delete the entry. Then the SCREEN (real browser, the Journal workspace):
//   type an entry, tap AI Reflection, every section shows, the panel expands
//   and closes, a second tap shows the saved one, delete it, delete the entry.
//
//   npx tsx tests/live-journal-reflection-check.ts
import { api } from "./smoke/fixture/api";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { entryFingerprint } from "../shared/journal-reflection";
import { createRequire } from "node:module";
import { UI_BASE } from "./smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";

const req = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return req("playwright"); } catch { return req("/opt/node-tools/node_modules/playwright"); }
})();

const TEXT =
  "Today I barely left the car. It was raining and cold and I worked on my app the whole day. " +
  "I only got out once. I keep telling myself it's fine but it doesn't feel fine, and I'm tired of feeling stuck in the same spot.";

let failures = 0;
const check = (ok: boolean, what: string, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${!ok && detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 400)}` : ""}`);
  if (!ok) failures++;
};

(async () => {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-journal-reflection-check" });
  let entryId: string | null = null;
  try {
    const today = new Date().toISOString().slice(0, 10);
    const made = await api("POST", "/journal", { date: today, mood: "bad", title: "Reflection check", content: TEXT, tags: [] });
    check(made.ok && !!made.data?.id, "an entry is saved", made.data);
    entryId = made.data?.id;
    if (!entryId) return;
    const url = `/workspace/journal/entries/${entryId}/reflection`;

    const none = await api("GET", url);
    check(none.ok && none.data?.reflection === null, "a new entry has no reflection (nothing made on its own)", { status: none.status, data: none.data });

    const t0 = Date.now();
    const made2 = await api("POST", url);
    const s = made2.data?.reflection;
    const r = s?.reflection;
    check(made2.ok && !!r, `a reflection is made (${Math.round((Date.now() - t0) / 1000)} s)`, { status: made2.status, data: made2.data });
    if (r) {
      check(typeof r.reading === "string" && r.reading.length > 20, "it has a reading");
      check(typeof r.needToHear === "string" && r.needToHear.length > 10, "it has \"What You Might Need to Hear\"");
      check(Array.isArray(r.emotions) && r.emotions.length > 0, "it names emotions");
      check(Array.isArray(r.suggestions), "it has suggestions");
      check(s.fingerprint === entryFingerprint(TEXT), "it is a reflection of the saved text");
      check(/not a therapist|companion/i.test(String(s.boundary)), "the boundary line is shown with it");
      console.log("  reading:", r.reading);
      console.log("  need to hear:", r.needToHear);
    }

    const entry = await api("GET", `/journal`);
    const row = (entry.data as any[]).find((e) => e.id === entryId);
    check(row?.content === TEXT, "the entry itself is unchanged");

    const back = await api("GET", url);
    check(back.ok && back.data?.reflection?.fingerprint === s?.fingerprint, "reopening reads the saved reflection back", back.data);

    const edited = await api("PATCH", `/journal/${entryId}`, { content: `${TEXT} Later I went for a walk and it helped.` });
    check(edited.ok, "the entry can still be edited");
    const after = await api("GET", url);
    check(after.ok && after.data?.reflection?.fingerprint === s?.fingerprint, "an edit does not silently re-make the reflection (it reads as changed)");

    const del = await api("DELETE", url);
    check(del.ok, "the reflection can be deleted", del.data);
    const gone = await api("GET", url);
    check(gone.ok && gone.data?.reflection === null, "after delete there is none", gone.data);

    // ── the screen ────────────────────────────────────────────────────────
    const uiText = `Browser reflection check ${Date.now()}. ${TEXT}`;
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "America/Los_Angeles" });
      const page = await ctx.newPage();
      const tid = (id: string) => page.locator(`[data-testid="${id}"]`).first();
      await page.goto(UI_BASE);
      await tid("input-signin-email").waitFor({ timeout: 30000 });
      await tid("input-signin-email").fill(LIVE_EMAIL);
      await tid("input-signin-password").fill(LIVE_PASSWORD);
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="page-dashboard"]', { timeout: 30000 });
      await page.goto(`${UI_BASE}/#/workspace/journal`);
      await tid("input-journal-free-text").waitFor({ timeout: 30000 });
      await tid("input-journal-free-text").fill(uiText);
      await tid("button-journal-reflection").click();
      const shown = await tid("reflection-need-to-hear").waitFor({ timeout: 90000 }).then(() => true, () => false);
      check(shown, "screen: a tap on AI Reflection opens the panel with \"What You Might Need to Hear\"");
      if (!shown) console.log("  panel says:", await page.locator('[data-testid="journal-reflection-panel"]').innerText().catch(() => "(no panel)"));
      for (const id of ["reflection-reading", "reflection-emotions"]) check(await tid(id).isVisible(), `screen: ${id} is shown`);
      await tid("button-journal-reflection-expand").click();
      check((await tid("journal-reflection-panel").getAttribute("data-expanded")) === "1", "screen: the panel expands");
      await tid("button-journal-reflection-close").click();
      check(await tid("journal-reflection-panel").isHidden(), "screen: the panel closes");
      await tid("button-journal-reflection").click();
      check(await tid("reflection-need-to-hear").waitFor({ timeout: 15000 }).then(() => true, () => false), "screen: a second tap shows the saved reflection");
      const list: any[] = (await api("GET", "/journal")).data;
      const uiEntry = list.find((e) => String(e.content || "").startsWith("Browser reflection check") && e.content.includes(uiText.slice(0, 40)));
      check(!!uiEntry, "screen: the entry was saved before reflecting");
      if (uiEntry) {
        const saved = await api("GET", `/workspace/journal/entries/${uiEntry.id}/reflection`);
        check(!!saved.data?.reflection, "screen: the reflection is stored beside that entry");
        await tid("button-journal-reflection-delete").click();
        await tid("button-journal-reflection-delete").click();
        const gone = await (async () => { for (let i = 0; i < 20; i++) { const g = await api("GET", `/workspace/journal/entries/${uiEntry.id}/reflection`); if (g.data?.reflection === null) return true; await new Promise((r) => setTimeout(r, 500)); } return false; })();
        check(gone, "screen: Delete (two taps) removes it");
        await api("DELETE", `/journal/${uiEntry.id}`).catch(() => {});
      }
      // ── the phone (touch): a short entry says what it needs; Ask AI answers a tap ──
      const dev = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1, timezoneId: "America/Los_Angeles" };
      const phone = await (await browser.newContext(dev)).newPage();
      const pt = (id: string) => phone.locator(`[data-testid="${id}"]`).first();
      await phone.goto(UI_BASE);
      await pt("input-signin-email").waitFor({ timeout: 30000 });
      await pt("input-signin-email").fill(LIVE_EMAIL);
      await pt("input-signin-password").fill(LIVE_PASSWORD);
      await phone.keyboard.press("Enter");
      await phone.waitForSelector('[data-testid="page-dashboard"]', { timeout: 30000 });
      await phone.goto(`${UI_BASE}/#/workspace/journal`);
      await pt("input-journal-free-text").waitFor({ timeout: 30000 });
      const shortText = `Phone check ${Date.now()} nothing`;
      await pt("input-journal-free-text").fill(shortText);
      await pt("button-journal-reflection").tap();
      check(await pt("journal-reflection-too-short").waitFor({ timeout: 10000 }).then(() => true, () => false), "phone: a tap on a short entry says how many more words it needs");
      await pt("button-journal-reflection-close").tap();
      await pt("input-journal-free-text").evaluate((el: HTMLElement) => el.blur());
      await pt("journal-ai-input").waitFor({ state: "visible", timeout: 10000 });
      await pt("journal-ai-input").tap();
      await pt("journal-ai-input").fill("What went well today?");
      await pt("journal-ai-send").tap();
      check(await pt("journal-ai-answer").waitFor({ timeout: 90000 }).then(() => true, () => false), "phone: a tap on Ask AI gets an answer");
      const phoneEntries: any[] = (await api("GET", "/journal")).data;
      for (const e of phoneEntries.filter((e) => String(e.content || "").startsWith("Phone check "))) await api("DELETE", `/journal/${e.id}`).catch(() => {});
    } finally {
      await browser.close();
    }
  } finally {
    if (entryId) await api("DELETE", `/journal/${entryId}`).catch(() => {});
    await release();
    console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
    process.exit(failures ? 1 : 0);
  }
})();
