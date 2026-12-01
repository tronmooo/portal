// Live check: journal entries and AI Reflection (J9, J10), end to end, on the
// DEPLOYED app with the smoke account. It takes the account's gate lock and
// removes what it made.
//
//   API: write an entry → no reflection (saving makes none) → ask for one
//   (the real, fast model) → one paragraph of about 40–70 words, the entry
//   unchanged → read back (same fingerprint) → edit (stale, not re-made) →
//   Refresh replaces it (still one) → delete → none.
//   SCREEN, desktop and phone (touch): write an entry, + New opens a blank
//   page at once, write a second one the same day, the New Entry tab starts a
//   third; no reflection was made for any; tap AI Reflection on two of them
//   (the second while the first is still being written); each shows its own
//   paragraph under the entry and folds away; RELOAD; every entry is still
//   there and each reopened entry shows its own saved reflection without
//   asking again; an edit offers Refresh, which replaces it.
//
//   npx tsx tests/live-journal-reflection-check.ts
import { api } from "./smoke/fixture/api";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { entryFingerprint, wordCount } from "../shared/journal-reflection";
import { createRequire } from "node:module";
import { UI_BASE } from "./smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";
import { requireLiveTestAccount } from "./helpers/test-account";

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
const reflUrl = (id: string) => `/workspace/journal/entries/${id}/reflection`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function journalRows(prefix: string): Promise<any[]> {
  const list: any[] = (await api("GET", "/journal")).data || [];
  return list.filter((e) => String(e.content || "").startsWith(prefix));
}

async function apiPart() {
  const today = new Date().toISOString().slice(0, 10);
  const made = await api("POST", "/journal", { date: today, mood: "bad", title: "Reflection check", content: TEXT, tags: [] });
  check(made.ok && !!made.data?.id, "api: an entry is saved", made.data);
  const id = made.data?.id;
  if (!id) return;
  try {
    const none = await api("GET", reflUrl(id));
    check(none.ok && none.data?.reflection === null, "api: saving an entry makes no reflection", { status: none.status, data: none.data });
    const t0 = Date.now();
    const r1 = await api("POST", reflUrl(id));
    const s = r1.data?.reflection;
    const secs = Math.round((Date.now() - t0) / 1000);
    check(r1.ok && !!s?.reflection?.summary, `api: a reflection is made (${secs} s)`, { status: r1.status, data: r1.data });
    if (!s) return;
    const words = wordCount(s.reflection.summary);
    check(words >= 25 && words <= 75 && !/\n\s*\n/.test(s.reflection.summary), `api: it is one short paragraph (${words} words)`, s.reflection.summary);
    check(secs <= 20, `api: it comes back quickly (${secs} s)`);
    check(s.fingerprint === entryFingerprint(TEXT), "api: it is a reflection of the saved text");
    check(/not a therapist|companion/i.test(String(s.boundary)), "api: the boundary line comes with it");
    console.log("  summary:", s.reflection.summary);
    const row = (await api("GET", "/journal")).data.find((e: any) => e.id === id);
    check(row?.content === TEXT, "api: the entry itself is unchanged");
    const back = await api("GET", reflUrl(id));
    check(back.data?.reflection?.fingerprint === s.fingerprint && back.data?.reflection?.reflection?.summary === s.reflection.summary, "api: reopening reads the same saved reflection back");
    await api("PATCH", `/journal/${id}`, { content: `${TEXT} Later I went for a walk and it helped.` });
    const after = await api("GET", reflUrl(id));
    check(after.data?.reflection?.fingerprint === s.fingerprint, "api: an edit does not silently re-make it");
    const again = await api("POST", reflUrl(id));
    check(again.ok && again.data?.reflection?.fingerprint === entryFingerprint(`${TEXT} Later I went for a walk and it helped.`), "api: Refresh replaces it with one for the edited entry");
    const del = await api("DELETE", reflUrl(id));
    check(del.ok && del.data?.deleted === true, "api: it can be removed (there was one row)", del.data);
    const gone = await api("GET", reflUrl(id));
    check(gone.data?.reflection === null, "api: after removing, there is none");
  } finally {
    await api("DELETE", `/journal/${id}`).catch(() => {});
  }
}

async function screenPart(browser: any, phone: boolean) {
  const who = phone ? "phone" : "desktop";
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1, timezoneId: "America/Los_Angeles" }
    : { viewport: { width: 1280, height: 900 }, timezoneId: "America/Los_Angeles" });
  const page = await ctx.newPage();
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`).first();
  const press = async (id: string) => (phone ? tid(id).tap() : tid(id).click());
  const stamp = `${who} check ${Date.now()}`;
  const texts = [
    `${stamp} A. The morning was slow and grey. I sat with coffee and kept putting off the call to my sister about the holidays, because I know it will turn into the same argument.`,
    `${stamp} B. In the afternoon I finally went outside and walked to the park. It was cold but the light was nice, and for the first time all week my head felt quiet.`,
    `${stamp} C. Evening, short one.`,
  ];
  const typeEntry = async (text: string) => {
    await tid("input-journal-free-text").fill(text);
  };
  try {
    await page.goto(UI_BASE);
    await tid("input-signin-email").waitFor({ timeout: 30000 });
    await tid("input-signin-email").fill(LIVE_EMAIL);
    await requireLiveTestAccount(); // a test account, or the run stops
    await tid("input-signin-password").fill(LIVE_PASSWORD);
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="page-dashboard"]', { timeout: 30000 });
    await page.goto(`${UI_BASE}/#/workspace/journal?tab=new`);
    await tid("input-journal-free-text").waitFor({ timeout: 30000 });
    // Start clean: a remembered entry from today may have reopened.
    if ((await tid("input-journal-free-text").inputValue()).trim()) await press("button-journal-done");

    // Three entries the same day: + New, then the New Entry tab.
    await typeEntry(texts[0]);
    await sleep(2500);
    await press("button-journal-done");
    check((await tid("input-journal-free-text").inputValue()) === "", `${who}: + New opens a blank entry at once`);
    await typeEntry(texts[1]);
    await sleep(2500);
    // The tabs step aside while the keyboard is up (W11): put it away first, as a person would.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await tid("workspace-tab-new").waitFor({ state: "visible", timeout: 10000 });
    await press("workspace-tab-new");
    check((await tid("input-journal-free-text").inputValue()) === "", `${who}: the New Entry tab opens a blank entry`);
    await typeEntry(texts[2]);
    await sleep(3000);
    let rows: any[] = [];
    for (let i = 0; i < 10 && rows.length < 3; i++) { rows = await journalRows(stamp); if (rows.length < 3) await sleep(1000); }
    const byLetter = (l: string) => rows.find((e) => String(e.content).startsWith(`${stamp} ${l}.`));
    const [A, B, C] = ["A", "B", "C"].map(byLetter);
    check(!!A && !!B && !!C && A.content === texts[0] && B.content === texts[1], `${who}: three separate entries, none written over`, rows.map((r) => r.content.slice(0, 60)));
    check(!!A && !!B && !!C && new Set([A.date, B.date, C.date].map((d: string) => String(d).slice(0, 10))).size === 1, `${who}: all on the same day`);
    if (!A || !B || !C) return;
    for (const e of [A, B, C]) {
      const g = await api("GET", reflUrl(e.id));
      check(g.data?.reflection === null, `${who}: no reflection was made for entry ${e.content.slice(stamp.length + 1, stamp.length + 2)} on saving`);
    }

    // Reflect on A, and on B while A's is still on its way.
    const openRow = async (id: string) => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      if (phone && !(await tid(`journal-row-${id}`).isVisible().catch(() => false))) await press("button-journal-rail");
      await tid(`journal-row-${id}`).waitFor({ timeout: 15000 });
      await press(`journal-row-${id}`);
      await sleep(400);
    };
    await openRow(A.id);
    await press("button-journal-reflection");
    await openRow(B.id);
    check(!(await tid("reflection-summary").isVisible().catch(() => false)), `${who}: A's reflection does not show on B`);
    await press("button-journal-reflection");
    const shownB = await tid("reflection-summary").waitFor({ timeout: 60000 }).then(() => true, () => false);
    check(shownB, `${who}: B's reflection appears under B`);
    if (shownB) {
      const panel = tid("journal-reflection-panel");
      const box = await panel.boundingBox();
      const writing = await tid("input-journal-free-text").boundingBox();
      check(!!box && !!writing && box.y >= writing.y + writing.height - 2, `${who}: it sits directly under the entry`);
      check(wordCount(await tid("reflection-summary").innerText()) <= 75, `${who}: it is short`);
      await press("button-journal-reflection-toggle");
      check(!(await tid("reflection-summary").isVisible()), `${who}: it folds away`);
      await press("button-journal-reflection-toggle");
      check(await tid("reflection-summary").isVisible(), `${who}: and opens again`);
    }
    let rA = null, rB = null;
    for (let i = 0; i < 60 && !(rA && rB); i++) {
      rA = (await api("GET", reflUrl(A.id))).data?.reflection ?? null;
      rB = (await api("GET", reflUrl(B.id))).data?.reflection ?? null;
      if (!(rA && rB)) await sleep(1000);
    }
    check(!!rA && !!rB && rA.fingerprint === entryFingerprint(texts[0]) && rB.fingerprint === entryFingerprint(texts[1]), `${who}: each entry has its own saved reflection`);
    check(!!rA && !!rB && rA.reflection.summary !== rB.reflection.summary, `${who}: and they differ`);
    const c = (await api("GET", reflUrl(C.id))).data?.reflection;
    check(c === null, `${who}: the entry without a tap still has none`);

    // Reload: everything is still there; reopening shows the saved one, not a new one.
    await page.reload();
    await tid("input-journal-free-text").waitFor({ timeout: 30000 });
    const kept = await journalRows(stamp);
    check(kept.length === 3, `${who}: after a reload all three entries are saved`, kept.length);
    await openRow(A.id);
    check(await tid("reflection-summary").waitFor({ timeout: 15000 }).then(() => true, () => false), `${who}: reopened A shows its saved reflection`);
    check(rA ? (await tid("reflection-summary").innerText()).trim() === rA.reflection.summary : false, `${who}: the original one, not re-made`);
    check((await tid("input-journal-free-text").inputValue()) === texts[0], `${who}: and A's text is intact`);

    // An edit: Refresh replaces it, still one per entry.
    await tid("input-journal-free-text").fill(`${texts[0]} Later I did call her and it went better than I feared.`);
    check(await tid("journal-reflection-stale").waitFor({ timeout: 5000 }).then(() => true, () => false), `${who}: an edited entry says the reflection is older`);
    await press("button-journal-reflection-again");
    let refreshed = null;
    for (let i = 0; i < 60; i++) {
      refreshed = (await api("GET", reflUrl(A.id))).data?.reflection ?? null;
      if (refreshed && refreshed.fingerprint !== rA?.fingerprint) break;
      await sleep(1000);
    }
    check(!!refreshed && refreshed.fingerprint === entryFingerprint(`${texts[0]} Later I did call her and it went better than I feared.`), `${who}: Refresh replaced it with one for the edited entry`);
    await openRow(C.id);
    check(!(await tid("journal-reflection-panel").isVisible().catch(() => false)), `${who}: an entry with no reflection shows none`);
  } finally {
    for (const e of await journalRows(stamp)) await api("DELETE", `/journal/${e.id}`).catch(() => {});
    await ctx.close();
  }
}

(async () => {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-journal-reflection-check" });
  try {
    const only = process.env.ONLY; // "api" | "desktop" | "phone", for a quicker rerun
    if (!only || only === "api") await apiPart();
    const browser = await chromium.launch();
    try {
      for (const phone of [false, true].filter((p) => !only || only === (p ? "phone" : "desktop"))) {
        try { await screenPart(browser, phone); }
        catch (err) { check(false, `${phone ? "phone" : "desktop"}: the screen run stopped`, String((err as Error)?.stack || err).slice(0, 600)); }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await release();
    console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
    process.exit(failures ? 1 : 0);
  }
})();
