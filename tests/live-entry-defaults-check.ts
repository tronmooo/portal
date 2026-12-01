// Live check (production, smoke account): a quick log carries the details of
// the last entry (CLAUDE.md rule 11c, shared/entry-defaults.ts). Owner,
// 2026-12-01, "Walk the Dog": a "+10 min" chip stored only the minutes.
//   API: a full walk, then { duration: 20 } as the chip sends it → the stored
//     entry has the activity, the count, and distance / calories scaled; an
//     edit of the minutes rescales them.
//   Browser (desktop mouse and phone touch): the tracker's Add entry dialog →
//     tap "+10 min" → the server's new entry carries the last walk's details.
//   npx tsx tests/live-entry-defaults-check.ts   (MODE=desktop|phone|api for one)
import { api } from "./smoke/fixture/api";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { list } from "./helpers/live-workflow";
import { chromium, openSignedIn, t, type Surface } from "./helpers/live-browser";

const MODE = process.env.MODE || "both";
let failed = false;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed = true; };
const NAME_RE = /^ED[A-Z0-9]{4} Walk the Dog$/;
const FIELDS = [
  { name: "activityType", type: "text" },
  { name: "count", type: "number" },
  { name: "duration", type: "number", unit: "min", isPrimary: true },
  { name: "caloriesBurned", type: "number" },
];
const FIRST = { activityType: "walk", count: 1, distance: 0.5, duration: 10, caloriesBurned: 43 };

async function makeTracker(undo: Array<() => Promise<unknown>>) {
  const tag = `ED${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const made = await api("POST", "/trackers", { name: `${tag} Walk the Dog`, category: "custom", unit: "min", fields: FIELDS });
  const id = made.data?.id;
  if (!id) throw new Error(`could not make the tracker: ${made.status} ${JSON.stringify(made.data).slice(0, 200)}`);
  undo.push(() => api("DELETE", `/trackers/${id}`));
  const first = await api("POST", `/trackers/${id}/entries`, { values: FIRST, timestamp: new Date(Date.now() - 3600_000).toISOString() });
  if (!first.ok) throw new Error(`could not log the first walk: ${first.status}`);
  return { id, name: `${tag} Walk the Dog` };
}
const entriesOf = async (id: string) => (list((await api("GET", "/trackers")).data).find((x) => x.id === id)?.entries || []) as any[];

async function runApi(undo: Array<() => Promise<unknown>>) {
  const { id } = await makeTracker(undo);
  const r = await api("POST", `/trackers/${id}/entries`, { values: { duration: 20 }, allowDuplicate: true });
  const v = r.data?.values || {};
  check(r.ok && v.activityType === "walk" && Number(v.count) === 1 && Number(v.distance) === 1 && Number(v.caloriesBurned) === 86,
    `[api] a +20 min quick log stores walk, count 1, 1 mi, 86 cal (${JSON.stringify(v)})`);
  const stored = (await entriesOf(id)).find((e) => e.id === r.data?.id);
  check(!!stored && stored.values?.caloriesBurned === 86, `[api] read back from the list: ${JSON.stringify(stored?.values)}`);
  const ed = await api("PATCH", `/trackers/${id}/entries/${r.data?.id}`, { values: { ...v, duration: 30 } });
  const ev = ed.data?.values || {};
  check(ed.ok && Number(ev.distance) === 1.5 && Number(ev.caloriesBurned) === 129 && Number(ev.count) === 1,
    `[api] editing the minutes to 30 rescales to 1.5 mi and 129 cal (${JSON.stringify(ev)})`);
}

async function runBrowser(browser: any, surface: Surface, undo: Array<() => Promise<unknown>>) {
  const L = (s: string) => `[${surface}] ${s}`;
  const { id, name } = await makeTracker(undo);
  const s = await openSignedIn(browser, surface);
  const { page } = s;
  const hit = (loc: any) => (surface === "phone" ? loc.tap() : loc.click());
  try {
    await s.open("/trackers");
    await page.waitForSelector(t("page-trackers"), { timeout: 30000 });
    await page.reload();
    await page.waitForSelector(t("page-trackers"), { timeout: 30000 });
    const card = page.getByText(name).locator("visible=true").first();
    await card.waitFor({ timeout: 20000 });
    await card.scrollIntoViewIfNeeded();
    await hit(card);
    const addEntry = page.locator(t("button-add-entry-detail")).locator("visible=true").first();
    await addEntry.waitFor({ timeout: 15000 });
    await hit(addEntry);
    const chip = page.locator(t("quick-log-10")).locator("visible=true").first();
    await chip.waitFor({ timeout: 10000 });
    check((await s.overflow()) === "", L(`the Add entry dialog fits the screen${await s.overflow() ? ` — ${await s.overflow()}` : ""}`));
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${surface}-quick-log.png` }).catch(() => undefined);
    await hit(chip);
    let got: any;
    for (let i = 0; i < 40 && !got; i++) {
      const e = await entriesOf(id);
      if (e.length >= 2) got = e.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
      if (!got) await page.waitForTimeout(250);
    }
    const v = got?.values || {};
    check(!!got && Number(v.duration) === 10 && v.activityType === "walk" && Number(v.count) === 1 && Number(v.distance) === 0.5 && Number(v.caloriesBurned) === 43,
      L(`tap "+10 min" → the server's entry is 10 min, walk, count 1, 0.5 mi, 43 cal (${JSON.stringify(v)})`));
    const p = s.problems();
    check(p.length === 0, L(`no script or server error${p.length ? ` — ${p.join("; ")}` : ""}`));
  } catch (err: any) {
    check(false, L(`stopped: ${String(err?.message || err).split("\n")[0].slice(0, 240)}`));
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${surface}-stopped.png` }).catch(() => undefined);
  } finally {
    await s.close();
  }
}

(async () => {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-entry-defaults-check" });
  const undo: Array<() => Promise<unknown>> = [];
  try {
    for (const x of list((await api("GET", "/trackers")).data)) if (NAME_RE.test(String(x.name))) await api("DELETE", `/trackers/${x.id}`);
    if (MODE === "both" || MODE === "api") await runApi(undo);
    if (MODE !== "api") {
      const browser = await chromium.launch();
      try {
        if (MODE !== "phone") await runBrowser(browser, "desktop", undo);
        if (MODE !== "desktop") await runBrowser(browser, "phone", undo);
      } finally { await browser.close(); }
    }
  } finally {
    for (const u of undo.reverse()) await u().catch(() => undefined);
    await release();
  }
  console.log(failed ? "\nFAILED" : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
