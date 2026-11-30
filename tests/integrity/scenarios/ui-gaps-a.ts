// Screen doors no other integrity scenario drove (gap list A), by hand in a
// real browser — as a desktop mouse and as a phone with touch (T1/T2). Each
// operation is held to: the stored row read straight from the database, the
// figures that depend on it (counted here, never copied from the app), the
// OTHER screens that show it (reached by in-app navigation, never a reload),
// "opening or cancelling writes nothing", one record for a double press, two
// taps for a destructive button (Rule 8), and an honest screen when the
// request fails.
//
// Not offered by any screen (so not in `covers`):
// - profile.create.ui (a person): no mounted screen creates a person or pet.
//   CreateProfileDialog is opened only from client/src/pages/trackers.tsx with
//   an asset / liability category filter (openAssetDialog, openLiabilityDialog);
//   profile-detail.tsx's "Add child" offers asset kinds only (NestedAssetType);
//   QuickCreateFab and OnboardingWizard are rendered nowhere (no JSX use in
//   client/src); ProfileSuggestionCard's "Yes" sends a chat message (the chat
//   door, which needs the AI provider this stack does not have).
// - dashboard.complete.ui (finish onboarding): OnboardingWizard is the only
//   caller of POST /api/onboarding/complete and it is mounted nowhere; a new
//   account lands on the dashboard (checked in ui-profiles.settings-wipe).
//   auth.tsx's OnboardingSection is a tutorial on the sign-in page that writes
//   nothing.
// - tracker.create.ui through the Trackers page: its "+ New Tracker" buttons
//   were removed (owner, 2026-05-21; CreateTrackerDialog is mounted with no
//   opener, profile-detail TrackersTab has no "New Tracker" button). The one
//   screen that creates a tracker is an AI Mode's Log tab ("Create the
//   tracker", AM7, components/modes/ModeParts.tsx LogTab) — driven below.
import zlib from "node:zlib";
import { scenario, must, type Ctx } from "../framework";
import { SB_URL, SB_ANON, SMOKE_USER_ID } from "../../smoke/fixture/account";
import { fetchWithRateLimitRetry, getSmokeToken } from "../../smoke/fixture/api";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;
const mine = `user_id=eq.${SMOKE_USER_ID}`;

const goto = async (s: any, route: string, pageId: string) => {
  await s.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, route);
  if (pageId) await s.page.waitForSelector(t(pageId), { timeout: 30000 });
  else { await s.page.waitForFunction((r: string) => window.location.hash.startsWith(`#${r}`), route, { timeout: 15000 }); await s.page.waitForSelector("main, [data-workspace-scroll]", { timeout: 30000 }); }
};
const surfaces = (ctx: Ctx) => [ctx.ui!.desktop, ctx.ui!.phone];
const vis = (s: any, sel: string) => s.page.locator(sel).locator("visible=true").first();
const tapIt = (s: any, loc: any, opts: any = {}) => (s.surface === "phone" ? loc.tap(opts) : loc.click(opts));
const press = async (s: any, sel: string) => { const el = vis(s, sel); await el.waitFor({ timeout: 15000 }); await tapIt(s, el); };
const seen = (loc: any, ms = 12000) => loc.waitFor({ timeout: ms }).then(() => true).catch(() => false);
const gone = (loc: any, ms = 10000) => loc.waitFor({ state: "hidden", timeout: ms }).then(() => true).catch(() => false);
/** Two presses as fast as a hand can: a double click with the mouse, two taps by touch. */
async function pressTwice(s: any, sel: string) {
  const el = vis(s, sel);
  await el.waitFor({ timeout: 15000 });
  if (s.surface === "phone") { await el.tap().catch(() => undefined); await el.tap({ timeout: 300 }).catch(() => undefined); }
  else await el.dblclick().catch(() => undefined);
}
async function typeInto(s: any, sel: string, value: string) {
  const el = vis(s, sel);
  await el.waitFor({ timeout: 15000 });
  await el.fill(value);
}
async function showsText(s: any, text: string | RegExp, ms = 12000): Promise<boolean> {
  return seen(s.page.getByText(text, { exact: false }).locator("visible=true").first(), ms);
}
async function poll<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 12000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > until) return v;
    await sleep(400);
  }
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
  // No AI provider on the isolated stack: an AI route answering 503 is the expected state there.
  const problems = s.problems().filter((p: string) => !(process.env.INTEGRITY_NO_AI === "1" && /^503 /.test(p)));
  ctx.check("screen", problems.length === 0, L("no script error and no 5xx along the way"), problems.join("; "));
}
/** Fail the NEXT request matching (method, path) once — the network drops it. */
async function failOnce(s: any, method: string, pathRe: RegExp): Promise<{ hit: () => boolean; off: () => Promise<void> }> {
  let hit = false;
  const handler = async (route: any) => {
    const req = route.request();
    if (!hit && req.method() === method && pathRe.test(new URL(req.url()).pathname)) { hit = true; await route.abort("failed"); return; }
    await route.continue();
  };
  await s.page.route("**/api/**", handler);
  return { hit: () => hit, off: () => s.page.unroute("**/api/**", handler) };
}
/** Requests (method + path) the page sends to /api while `fn` runs. */
async function requestsDuring(s: any, re: RegExp, fn: () => Promise<void>): Promise<string[]> {
  const out: string[] = [];
  const on = (r: any) => { const u = new URL(r.url()); if (re.test(u.pathname)) out.push(`${r.method()} ${u.pathname}`); };
  s.page.on("request", on);
  try { await fn(); } finally { s.page.off("request", on); }
  return out;
}

// ── preference rows, straight from Postgres (the account's own token) ─────────
async function dbWrite(method: "POST" | "PATCH" | "DELETE", q: string, body?: unknown): Promise<any[]> {
  const { response } = await fetchWithRateLimitRetry(`${SB_URL}/rest/v1/${q}`, {
    method,
    headers: { apikey: SB_ANON, Authorization: `Bearer ${await getSmokeToken()}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${q} → ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : [];
}
const prefRow = async (ctx: Ctx, key: string) => (await ctx.db.rows("preferences", `key=eq.${enc(key)}`))[0] ?? null;
const prefVal = async (ctx: Ctx, key: string) => { const r = await prefRow(ctx, key); return r ? JSON.parse(r.value) : null; };
async function restorePref(key: string, before: any | null) {
  if (before) {
    const upd = await dbWrite("PATCH", `preferences?key=eq.${enc(key)}&${mine}`, { value: before.value });
    if (upd.length === 0) await dbWrite("POST", "preferences", { user_id: SMOKE_USER_ID, key, value: before.value });
  } else await dbWrite("DELETE", `preferences?key=eq.${enc(key)}&${mine}`);
}
const storedModes = async (ctx: Ctx): Promise<any[]> => {
  const v = await prefVal(ctx, "ai_modes");
  return Array.isArray(v) ? v : Array.isArray(v?.modes) ? v.modes : [];
};

/** On #/trackers: its card, or — a tracker with no entries — its line in the folded "No Data" pile. */
async function trackerListed(s: any, id: string): Promise<boolean> {
  if (await seen(vis(s, t(`card-tracker-${id}`)), 5000)) return true;
  if (!(await seen(vis(s, t("no-data-pile-toggle")), 3000))) return false;
  if (!(await s.page.locator(t(`no-data-tracker-${id}`)).locator("visible=true").count())) await press(s, t("no-data-pile-toggle"));
  return seen(vis(s, t(`no-data-tracker-${id}`)), 8000);
}

// ─────────────────────────────────────────────────────────────────────────────
scenario({
  id: "ui-gaps-a.ai-mode",
  title: "An AI Mode built from a description, saved once (double press), its Log tab's tracker created once on a tap, then the mode deleted in two taps (mouse and touch): the ai_modes row gains and loses exactly that mode, the tracker stays, every list follows without a reload",
  area: "AI Modes",
  // Written against the builder's FIXED RULES (no model): it relies on the
  // proposal they give (a Log tab with its tracker) and on an answer within
  // seconds. On a deployed app the real model writes the proposal (25 s, and
  // its own choice of tabs), so there it errored or failed on what the model
  // happened to build (production, 2026-11-30). The model-built path is
  // chat.ai-mode-talk-and-customize and tests/live-ai-modes-check.ts.
  isolatedOnly: true,
  browser: true,
  covers: ["aiMode.create.ui", "aiMode.delete.ui", "tracker.create.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const modes0Row = await prefRow(ctx, "ai_modes");
    ctx.cleanup(() => restorePref("ai_modes", modes0Row));
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const who = s.surface === "phone" ? "Pike" : "Ames";
      const modeName = `${ctx.tag} ${who} Study`;
      const trackerName = `${ctx.tag} ${who} sessions`;
      const before = await storedModes(ctx);
      const beforeJson = JSON.stringify(before);
      const trackersByName = () => ctx.db.rows("trackers", `name=eq.${enc(trackerName)}`);
      ctx.cleanup(async () => { for (const r of await trackersByName()) await ctx.api("DELETE", `/trackers/${r.id}`); });

      await goto(s, "/dashboard", "page-dashboard");
      await goto(s, "/workspace/modes", "workspace-modes");
      const reloads = watchReloads(s);
      s.problems();

      // opening the list and the builder writes nothing (Rule 3)
      ctx.step(L("open #/workspace/modes, then the Create Mode tab"));
      await press(s, t("workspace-tab-create"));
      await vis(s, t("mode-builder")).waitFor({ timeout: 10000 });
      await sleep(800);
      ctx.check("db", JSON.stringify(await storedModes(ctx)) === beforeJson, L("opening the modes and the builder writes nothing (Rule 3)"));

      // a proposal writes nothing; Discard writes nothing (AM4, W5)
      const said = "Help me track my study sessions";
      ctx.step(L(`describe "${said}", press Generate, then Discard`));
      await typeInto(s, t("mode-description"), said);
      await press(s, t("mode-generate"));
      ctx.check("action", await seen(vis(s, t("mode-review")), 20000), L("the builder answers with a proposal to review (fixed rules: no AI here)"));
      ctx.check("db", JSON.stringify(await storedModes(ctx)) === beforeJson, L("a proposal writes nothing (AM4)"));
      await press(s, t("mode-review-discard"));
      await vis(s, t("mode-builder")).waitFor({ timeout: 8000 });
      await sleep(600);
      ctx.check("db", JSON.stringify(await storedModes(ctx)) === beforeJson, L("Discard writes nothing"));

      // the proposal again, named for this run, its log tab's tracker renamed
      await typeInto(s, t("mode-description"), said);
      await press(s, t("mode-generate"));
      await vis(s, t("mode-review")).waitFor({ timeout: 20000 });
      ctx.step(L(`name it "${modeName}", its Log tab's tracker "${trackerName}"`));
      await typeInto(s, t("mode-name"), modeName);
      const trackerInput = vis(s, `input[aria-label="Tracker it saves to"]`);
      const hasLogTab = await seen(trackerInput, 5000);
      ctx.check("action", hasLogTab, L("the proposal has a Log tab that saves to a tracker"));
      if (hasLogTab) await trackerInput.fill(trackerName);

      // a dropped save stores nothing and says so; the review stays
      const fail = await failOnce(s, "POST", /^\/api\/workspace\/modes$/);
      await press(s, t("mode-review-save"));
      await sleep(1800);
      await fail.off();
      ctx.check("action", fail.hit(), L("the save request was dropped"));
      ctx.check("db", JSON.stringify(await storedModes(ctx)) === beforeJson, L("a dropped save stores nothing"));
      ctx.check("screen", await showsText(s, "Couldn't save the mode", 5000), L(`the screen says "Couldn't save the mode"`));
      ctx.check("screen", await seen(vis(s, t("mode-review")), 3000) && (await vis(s, t("mode-name")).inputValue().catch(() => "")) === modeName, L("the review is still open with the name typed"));

      // save with a double press: one mode
      ctx.step(L("press Save and open twice quickly"));
      await pressTwice(s, t("mode-review-save"));
      const after = await poll(() => storedModes(ctx), (ms) => ms.some((m) => m.name === modeName), 15000);
      await sleep(1500);
      const rows = await storedModes(ctx);
      const named = rows.filter((m) => m.name === modeName);
      ctx.check("action", after.some((m) => m.name === modeName), L("the mode was saved"));
      ctx.same("db", named.length, 1, L("ONE stored mode with that name (a double press)"));
      ctx.same("derived", rows.length, before.length + 1, L("the stored list grew by exactly one"));
      ctx.check("db", before.every((b) => rows.some((r) => r.id === b.id && r.name === b.name)), L("every other mode is as it was"));
      const mode = named[0];
      if (!mode) { endSurface(ctx, s, L, reloads, ""); continue; }
      const logTab = (mode.tabs || []).find((x: any) => x.kind === "log");
      ctx.check("db", !!logTab && logTab.tracker?.name === trackerName && mode.journal !== true && !(mode.access || []).includes("journal"), L("the stored mode keeps the edited Log tab's tracker and does not read the journal (AM3)"), JSON.stringify({ log: logTab?.tracker, access: mode.access }));
      ctx.check("screen", await poll(async () => (await s.page.evaluate(() => window.location.hash)) as string, (h) => h.startsWith(`#/workspace/mode/${mode.id}`), 10000).then((h) => h.startsWith(`#/workspace/mode/${mode.id}`)), L("Save opens the new mode"));

      // the Log tab: a tracker only on the person's tap (AM7), one for a double tap (Rule 11)
      ctx.same("db", (await trackersByName()).length, 0, L("saving a mode creates no tracker (AM7)"));
      if (logTab) {
        await press(s, t(`workspace-tab-${logTab.id}`));
        ctx.check("screen", await seen(vis(s, t("mode-log-missing")), 15000), L("the Log tab says the tracker does not exist yet and offers to create it"));
        await sleep(600);
        ctx.same("db", (await trackersByName()).length, 0, L("opening the Log tab writes nothing (Rule 3)"));
        ctx.step(L("press Create the tracker twice quickly"));
        const sent = await requestsDuring(s, /^\/api\/trackers$/, async () => { await pressTwice(s, t("mode-log-create")); await sleep(2500); });
        ctx.step(L(`requests: ${sent.join(", ") || "none"}`));
        const trs = await poll(() => trackersByName(), (r) => r.length >= 1, 12000);
        await sleep(800);
        const trsNow = await trackersByName();
        ctx.check("action", trs.length >= 1, L("the tracker was created"));
        ctx.same("db", trsNow.length, 1, L("ONE tracker row (a double tap)"));
        const tr = trsNow[0];
        if (tr) {
          const fields = (Array.isArray(tr.fields) ? tr.fields : []).map((f: any) => `${f.name}:${f.type}`);
          const specFields = logTab.tracker.fields.map((f: any) => `${f.key}:${f.type}`);
          ctx.same("db", fields, specFields, L("the tracker has the Log tab's fields, in order"));
          ctx.check("db", Array.isArray(tr.linked_profiles) && tr.linked_profiles.length === 1 && tr.linked_profiles[0] === ctx.self.id, L("it belongs to the account holder (the Wellness subject)"), JSON.stringify(tr.linked_profiles));
          ctx.check("screen", await seen(vis(s, t("mode-log-form")), 12000), L("the Log tab turns into its form without a reload"));
          await goto(s, "/trackers", "page-trackers");
          ctx.check("screen", await trackerListed(s, tr.id), L("the Trackers page lists the new tracker (in-app navigation)"));
        }
      }

      // the list shows it; delete takes two taps; a dropped delete keeps it
      await goto(s, "/workspace/modes", "workspace-modes");
      ctx.check("screen", await seen(vis(s, t(`mode-row-${mode.id}`)), 12000), L("Your AI Modes lists the new mode without a reload"));
      const badge = ((await vis(s, t("workspace-tab-mine")).innerText().catch(() => "")) as string).replace(/\s+/g, " ");
      ctx.check("derived", new RegExp(`\\b${rows.length}\\b`).test(badge), L(`the tab's count reads ${rows.length}, the stored count`), badge);
      ctx.step(L("press Delete once"));
      await press(s, t(`mode-delete-${mode.id}`));
      await sleep(900);
      ctx.check("db", (await storedModes(ctx)).some((m) => m.id === mode.id), L("one tap only arms Delete (Rule 8)"));
      ctx.check("screen", /tap again/i.test(await vis(s, t(`mode-delete-${mode.id}`)).innerText().catch(() => "")), L(`the button now reads "Tap again…"`));
      const failD = await failOnce(s, "DELETE", new RegExp(`/api/workspace/modes/${mode.id}$`));
      await press(s, t(`mode-delete-${mode.id}`));
      await sleep(1800);
      await failD.off();
      ctx.check("action", failD.hit(), L("the delete request was dropped"));
      ctx.check("db", (await storedModes(ctx)).some((m) => m.id === mode.id), L("a dropped delete keeps the mode"));
      ctx.check("screen", await showsText(s, "Couldn't delete it", 5000), L(`the screen says "Couldn't delete it"`));
      ctx.check("screen", await seen(vis(s, t(`mode-row-${mode.id}`)), 3000), L("the mode is still listed"));
      ctx.step(L("press Delete, then again"));
      await press(s, t(`mode-delete-${mode.id}`));
      await sleep(400);
      await press(s, t(`mode-delete-${mode.id}`));
      const left = await poll(() => storedModes(ctx), (ms) => !ms.some((m) => m.id === mode.id), 12000);
      ctx.check("db", !left.some((m) => m.id === mode.id), L("the second tap removes the mode from the stored row"));
      ctx.same("derived", left.length, before.length, L("the stored list is back to its length before"));
      ctx.check("db", JSON.stringify(left) === beforeJson, L("every other mode is exactly as it was"));
      // AM2: deleting a mode forgets its conversation and memories. The row may
      // remain as an EMPTY row carrying `clearedAt` — WA13's "a forget always
      // wins" stamp, so a reply already in flight is not saved back.
      const modeMem = await prefVal(ctx, `ai_memory:mode-${mode.id}`);
      ctx.check("db", modeMem == null || ((modeMem.memories ?? []).length === 0 && (modeMem.turns ?? []).length === 0), L("the deleted mode's memory holds no memories and no conversation (AM2)"), JSON.stringify(modeMem).slice(0, 200));
      ctx.cleanup(() => dbWrite("DELETE", `preferences?key=eq.${enc(`ai_memory:mode-${mode.id}`)}&${mine}`));
      ctx.check("screen", await gone(vis(s, t(`mode-row-${mode.id}`))), L("it leaves the list without a reload"));
      if (logTab) ctx.same("db", (await trackersByName()).length, 1, L("deleting the mode leaves the person's tracker alone"));
      endSurface(ctx, s, L, reloads, await s.overflow());
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
scenario({
  id: "ui-gaps-a.person-tracker-link",
  title: "A person's Trackers tab (mouse and touch): unlink a tracker in two steps, link it back once (double press) — the tracker's owner list in the database follows, the tracker itself is kept, and the tab and the Trackers page follow without a reload",
  area: "People",
  browser: true,
  covers: ["profile.transfer.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const who = s.surface === "phone" ? "Pike" : "Ames";
      const person = must(await ctx.api("POST", "/profiles", { type: "person", name: `${ctx.tag} Robin ${who}`, fields: { relationship: "friend" } }), "create the person");
      ctx.cleanup(() => ctx.api("DELETE", `/profiles/${person.id}`));
      const mk = async (n: string) => {
        const tr = must(await ctx.api("POST", "/trackers", { name: `${ctx.tag} ${who} ${n}`, category: "custom", fields: [{ name: "value", type: "number", isPrimary: true }], linkedProfiles: [person.id] }), `create tracker ${n}`);
        ctx.cleanup(() => ctx.api("DELETE", `/trackers/${tr.id}`));
        return tr;
      };
      const keep = await mk("pushups"), move = await mk("plank");
      const owners = async (id: string) => ((await ctx.db.row("trackers", id))?.linked_profiles ?? null) as string[] | null;
      ctx.same("db", [await owners(keep.id), await owners(move.id)], [[person.id], [person.id]], L("both trackers are stored as the person's"));
      const total0 = await ctx.db.count("trackers", "id=not.is.null");

      await goto(s, "/dashboard", "page-dashboard");
      // A person's bare /profiles/:id opens the Info page; the Trackers tab is the
      // deep page's (profile-route-dispatch.tsx: an explicit tab slug asks for it).
      await goto(s, `/profiles/${person.id}/trackers`, "page-profile-detail");
      const reloads = watchReloads(s);
      s.problems();
      await press(s, t("tab-person-trackers"));
      const card = (id: string) => vis(s, t(`card-tracker-${id}`));
      if (!(await seen(card(move.id), 4000))) await press(s, t("button-toggle-tracker-group-custom"));
      ctx.check("screen", await seen(card(move.id)) && await seen(card(keep.id)), L("the person's Trackers tab lists both"));
      const tile = async () => Number(((await vis(s, t("trackers-summary")).innerText().catch(() => "")) as string).replace(/\s+/g, " ").match(/(\d+)\s*Trackers|Trackers\s*(\d+)/i)?.slice(1).find(Boolean) ?? NaN);
      ctx.same("derived", await tile(), 2, L("the Trackers tile counts 2"));
      await sleep(600);
      ctx.same("db", [await owners(keep.id), await owners(move.id)], [[person.id], [person.id]], L("opening the tab writes nothing (Rule 3)"));

      // unlink: the button asks first; Cancel keeps it
      ctx.step(L(`press Unlink on "${move.name}", Cancel; Unlink again, then Unlink in the dialog`));
      await press(s, t(`button-unlink-tracker-${move.id}`));
      await vis(s, t("dialog-confirm-unlink-tracker")).waitFor({ timeout: 8000 });
      await sleep(500);
      ctx.same("db", await owners(move.id), [person.id], L("the first press only asks (Rule 8)"));
      await tapIt(s, vis(s, t("dialog-confirm-unlink-tracker")).getByRole("button", { name: /^cancel$/i }));
      await gone(vis(s, t("dialog-confirm-unlink-tracker")));
      await sleep(600);
      ctx.same("db", await owners(move.id), [person.id], L("Cancel writes nothing"));

      // a dropped unlink keeps the owner and the card
      await press(s, t(`button-unlink-tracker-${move.id}`));
      const failU = await failOnce(s, "POST", new RegExp(`/api/profiles/${person.id}/unlink$`));
      await press(s, t("button-confirm-unlink-tracker"));
      await sleep(1800);
      await failU.off();
      ctx.check("action", failU.hit(), L("the unlink request was dropped"));
      ctx.same("db", await owners(move.id), [person.id], L("a dropped unlink changes nothing"));
      await s.page.keyboard.press("Escape").catch(() => undefined);
      await sleep(800);
      ctx.check("screen", await seen(card(move.id), 6000), L("after a dropped unlink the tracker is still listed"));

      await press(s, t(`button-unlink-tracker-${move.id}`));
      await vis(s, t("dialog-confirm-unlink-tracker")).waitFor({ timeout: 8000 });
      await press(s, t("button-confirm-unlink-tracker"));
      const o1 = await poll(() => owners(move.id), (o) => Array.isArray(o) && !o.includes(person.id));
      ctx.check("action", Array.isArray(o1) && !o1.includes(person.id), L("the unlink was saved"));
      ctx.same("db", o1, [], L("the tracker's owner list no longer names the person (and names nobody else)"));
      ctx.same("db", await owners(keep.id), [person.id], L("the other tracker is still the person's"));
      ctx.same("derived", await ctx.db.count("trackers", "id=not.is.null"), total0, L("unlinking deletes no tracker"));
      ctx.check("screen", await gone(card(move.id)), L("the card leaves the person's tab without a reload"));
      ctx.same("derived", await poll(tile, (n) => n === 1, 8000), 1, L("the Trackers tile counts 1"));
      await goto(s, "/trackers", "page-trackers");
      ctx.check("screen", await trackerListed(s, move.id), L("the Trackers page still lists it (in-app navigation)"));

      // link it back: the dialog offers only what can be linked; a double press links once
      // A person's bare /profiles/:id opens the Info page; the Trackers tab is the
      // deep page's (profile-route-dispatch.tsx: an explicit tab slug asks for it).
      await goto(s, `/profiles/${person.id}/trackers`, "page-profile-detail");
      await press(s, t("tab-person-trackers"));
      ctx.step(L("press Link Existing"));
      await press(s, t("button-link-tracker"));
      const dlg = vis(s, t("dialog-link-tracker"));
      await dlg.waitFor({ timeout: 8000 });
      ctx.check("screen", await seen(vis(s, t(`button-link-${move.id}`)), 8000), L("the dialog offers the unlinked tracker"));
      // A tracker belongs to ONE profile (PROFILE_EXCLUSIVE, server/supabase-storage.ts
      // linkProfileTo answers 409): one already owned by someone else is not an
      // action that applies here, so it is not offered (O4).
      const offered = await s.page.locator(`${t("dialog-link-tracker")} [data-testid^="button-link-"]`).evaluateAll((els: Element[]) => els.map((e) => (e.getAttribute("data-testid") || "").replace("button-link-", "")));
      const ownedElsewhere: string[] = [];
      for (const id of offered) { const o = await owners(id); if (Array.isArray(o) && o.length > 0 && !o.includes(person.id)) ownedElsewhere.push(id); }
      ctx.check("screen", ownedElsewhere.length === 0, L("the dialog offers no tracker that already belongs to another profile (it could not be linked: 409)"), `${ownedElsewhere.length} of ${offered.length} offered belong to someone else`);

      const failL = await failOnce(s, "POST", new RegExp(`/api/profiles/${person.id}/link$`));
      await press(s, t(`button-link-${move.id}`));
      await sleep(1800);
      await failL.off();
      ctx.check("action", failL.hit(), L("the link request was dropped"));
      ctx.same("db", await owners(move.id), [], L("a dropped link changes nothing"));
      ctx.check("screen", await showsText(s, "Failed", 5000), L("the screen says it failed"));
      ctx.check("screen", !(await card(move.id).count()), L("the tracker is not shown as linked"));

      ctx.step(L(`press Link on "${move.name}" twice quickly`));
      const sent = await requestsDuring(s, /\/api\/profiles\/[^/]+\/link$/, async () => { await pressTwice(s, t(`button-link-${move.id}`)); await sleep(2000); });
      ctx.step(L(`requests: ${sent.join(", ") || "none"}`));
      const o2 = await poll(() => owners(move.id), (o) => Array.isArray(o) && o.includes(person.id));
      ctx.check("action", Array.isArray(o2) && o2.includes(person.id), L("the link was saved"));
      ctx.same("db", o2, [person.id], L("the owner list names the person once"));
      ctx.check("screen", await gone(dlg, 8000), L("the dialog closes"));
      if (!(await seen(card(move.id), 4000))) await press(s, t("button-toggle-tracker-group-custom")).catch(() => undefined);
      ctx.check("screen", await seen(card(move.id), 10000), L("the card is back on the person's tab without a reload"));
      ctx.same("derived", await poll(tile, (n) => n === 2, 8000), 2, L("the Trackers tile counts 2 again"));
      ctx.same("derived", await ctx.db.count("trackers", "id=not.is.null"), total0, L("linking creates no tracker"));
      endSurface(ctx, s, L, reloads, await s.overflow());
    }
  },
});

// ── uploaded files ───────────────────────────────────────────────────────────
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function makePng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.from([0, ...Array.from({ length: w }, () => rgb).flat()])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** The stored file in the documents bucket (service key of the isolated stack); null when there is no such object. */
async function storedFile(path: string): Promise<Buffer | null> {
  const key = process.env.ISOLATED_SERVICE_KEY;
  if (!key) throw new Error("reading the documents bucket needs ISOLATED_SERVICE_KEY (the isolated stack)");
  const { response: r } = await fetchWithRateLimitRetry(`${SB_URL}/storage/v1/object/authenticated/documents/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  const body = Buffer.from(await r.arrayBuffer());
  if (r.ok) return body;
  if (/NoSuchKey|not_found/i.test(body.toString("utf8"))) return null;
  throw new Error(`storage read ${path}: ${r.status} ${body.toString("utf8").slice(0, 160)}`);
}
const statNum = async (s: any, id: string) => Number(((await vis(s, t(id)).innerText().catch(() => "")) as string).replace(/[^0-9]/g, "") || NaN);
async function artifactStats(s: any) {
  await vis(s, t("artifacts-summary")).waitFor({ timeout: 20000 });
  for (let i = 0; i < 30; i++) { if (/\d/.test(await vis(s, t("artifacts-stat-showing")).innerText().catch(() => ""))) break; await sleep(400); }
  return { total: await statNum(s, "artifacts-stat-showing"), files: await statNum(s, "artifacts-stat-files"), made: await statNum(s, "artifacts-stat-artifacts") };
}
const waitStats = (s: any, ok: (x: Awaited<ReturnType<typeof artifactStats>>) => boolean, ms = 12000) => poll(() => artifactStats(s), ok, ms);

scenario({
  id: "ui-gaps-a.document-purge",
  title: "An uploaded file purged from the Artifacts tab (mouse and touch): two steps, a dropped request keeps everything, a double press purges once — the documents row and the stored bytes are gone for good and the Artifacts counts follow without a reload",
  area: "Documents",
  // Its proof that the BYTES are gone reads the storage bucket with the service
  // key, which only the isolated stack has: on a deployed app it is skipped
  // (it used to error there: "needs ISOLATED_SERVICE_KEY", 2026-11-30).
  isolatedOnly: true,
  browser: true,
  covers: ["document.archive.ui"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const ss = surfaces(ctx);
    for (const s of ss) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const fileName = `${ctx.tag} ${s.surface} receipt.png`;
      const bytes = makePng(4 + ctx.int(1, 4), 4, [ctx.int(0, 255), ctx.int(0, 255), s.surface === "phone" ? 30 : 200]);
      const byName = () => ctx.db.rows("documents", `name=eq.${enc(fileName)}`);
      const live0 = await ctx.db.count("documents", "deleted_at=is.null");

      await goto(s, "/dashboard", "page-dashboard");
      await goto(s, "/artifacts", "");
      const reloads = watchReloads(s);
      s.problems();
      const st0 = await artifactStats(s);

      // the file, uploaded through the Documents tab's Upload control
      await goto(s, "/linked?tab=documents", "page-trackers");
      ctx.step(L(`upload "${fileName}" (${bytes.length} bytes)`));
      const input = s.page.locator(t("input-upload-document-global")).first();
      await input.waitFor({ state: "attached", timeout: 15000 });
      await input.setInputFiles({ name: fileName, mimeType: "image/png", buffer: bytes });
      const rows = await poll(byName, (r) => r.length >= 1, 20000);
      for (const r of rows) ctx.cleanup(() => ctx.api("POST", `/documents/${r.id}/purge`));
      const doc = rows[0];
      ctx.check("action", rows.length === 1 && !!doc?.storage_path, L("one document row with a stored file"), JSON.stringify(rows.map((r: any) => r.storage_path)));
      if (!doc) { endSurface(ctx, s, L, reloads, ""); continue; }
      ctx.check("db", !!(await storedFile(doc.storage_path))?.equals(bytes), L("the bucket holds the file byte for byte"));
      await goto(s, "/artifacts", "");
      const st1 = await waitStats(s, (x) => x.files === st0.files + 1);
      ctx.check("derived", st1.files === st0.files + 1 && st1.total === st0.total + 1 && st1.made === st0.made, L(`Artifacts: Files ${st0.files}→${st0.files + 1}, Total ${st0.total}→${st0.total + 1}`), JSON.stringify(st1));

      // two steps; Cancel keeps it
      const alert = s.page.getByRole("alertdialog");
      const openDelete = async () => {
        await press(s, t(`button-more-${doc.id}`));
        await press(s, t(`button-delete-${doc.id}`));
        await alert.waitFor({ timeout: 8000 });
      };
      ctx.step(L("⋯ → Delete…, then Cancel"));
      await openDelete();
      await sleep(500);
      ctx.check("db", (await ctx.db.row("documents", doc.id))?.deleted_at == null, L("the first press only asks (Rule 8)"));
      await tapIt(s, alert.getByRole("button", { name: /^cancel$/i }));
      await gone(alert);
      await sleep(600);
      ctx.check("db", (await ctx.db.row("documents", doc.id))?.deleted_at == null && !!(await storedFile(doc.storage_path)), L("Cancel keeps the row and the file"));

      // a dropped purge keeps everything, and the screen says so
      ctx.step(L("⋯ → Delete… → Delete while the network drops the request"));
      await openDelete();
      const fail = await failOnce(s, "POST", new RegExp(`/api/documents/${doc.id}/purge$`));
      await press(s, t("button-artifact-delete-confirm"));
      await sleep(2000);
      await fail.off();
      ctx.check("action", fail.hit(), L("the purge request was dropped"));
      ctx.check("db", (await ctx.db.row("documents", doc.id))?.deleted_at == null && !!(await storedFile(doc.storage_path)), L("a dropped purge keeps the row and the file"));
      ctx.check("screen", await showsText(s, /couldn.t delete|didn.t delete|not deleted|failed/i, 5000), L("the screen says the file was not deleted"));
      await s.page.keyboard.press("Escape").catch(() => undefined);
      await gone(alert, 5000);
      ctx.check("screen", await seen(vis(s, t(`artifact-card-${doc.id}`)), 6000), L("the file is still listed"));
      const stF = await artifactStats(s);
      ctx.check("screen", stF.files === st1.files, L(`and still counted (Files ${st1.files})`), JSON.stringify(stF));

      // purge, double press: once, for good
      ctx.step(L("⋯ → Delete… → Delete twice quickly"));
      await openDelete();
      const sent = await requestsDuring(s, /\/api\/documents\/[^/]+\/purge$/, async () => { await pressTwice(s, t("button-artifact-delete-confirm")); await sleep(2500); });
      ctx.step(L(`requests: ${sent.join(", ") || "none"}`));
      const d = await poll(() => ctx.db.row("documents", doc.id), (r) => r == null, 12000);
      ctx.check("action", d == null, L("the purge was carried out"));
      ctx.same("db", (await byName()).length, 0, L("no documents row is left for it — not even a soft-deleted one"));
      let blob: Buffer | null = bytes;
      for (let i = 0; i < 16 && blob; i++) { blob = await storedFile(doc.storage_path); if (blob) await sleep(500); }
      ctx.check("db", blob == null, L("the stored bytes are gone from the bucket"));
      ctx.same("derived", await ctx.db.count("documents", "deleted_at=is.null"), live0, L("the account's document count is back where it started"));
      ctx.check("screen", await gone(vis(s, t(`artifact-card-${doc.id}`))), L("it leaves the Artifacts tab without a reload"));
      await sleep(2500);
      ctx.check("screen", !(await s.page.locator(t(`artifact-card-${doc.id}`)).locator("visible=true").count()), L("and does not come back (a second press must not restore it)"));
      const st2 = await waitStats(s, (x) => x.files === st0.files);
      ctx.check("derived", st2.files === st0.files && st2.total === st0.total && st2.made === st0.made, L(`Artifacts counts are back to Total ${st0.total}, Files ${st0.files}`), JSON.stringify(st2));
      await goto(s, "/linked?tab=documents", "page-trackers");
      await sleep(1500);
      ctx.check("screen", !(await s.page.locator(t(`global-doc-${doc.id}`)).locator("visible=true").count()), L("the Documents tab does not list it (in-app navigation)"));
      endSurface(ctx, s, L, reloads, await s.overflow());
      if (s === ss[ss.length - 1]) {
        ctx.step(L("reload the Artifacts tab"));
        await goto(s, "/artifacts", "");
        await s.page.reload();
        const st3 = await artifactStats(s);
        ctx.check("screen", !(await s.page.locator(t(`artifact-card-${doc.id}`)).locator("visible=true").count()) && st3.files === st0.files, L("after a reload it is still gone"), JSON.stringify(st3));
      }
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
scenario({
  id: "ui-gaps-a.assistant-new-conversation",
  title: "Starting a new conversation with an assistant (Journal coach by mouse, Notes assistant by touch) takes two taps and empties ONLY that conversation: the memories stay, the other assistant is untouched, a dropped request keeps the conversation",
  area: "AI memory",
  browser: true,
  covers: ["memory.cancel.ui"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    const J = "ai_memory:journal", N = "ai_memory:notes";
    const [j0, n0] = [await prefRow(ctx, J), await prefRow(ctx, N)];
    ctx.cleanup(async () => { await restorePref(J, j0); await restorePref(N, n0); });
    for (const s of surfaces(ctx)) {
      const L = (x: string) => `[${s.surface}] ${x}`;
      const app = s.surface === "desktop" ? "journal" : "notes";
      const other = app === "journal" ? "notes" : "journal";
      const key = `ai_memory:${app}`, otherKey = `ai_memory:${other}`;
      const testId = app === "journal" ? "journal-coach" : "notes-assistant";
      const route = app === "journal" ? "/workspace/journal?tab=coach" : "/workspace/notes?tab=assistant";

      // each assistant is told something through the person's own door (no AI needed)
      const fact = `${ctx.tag} ${s.surface} my brother Leo lives in Lyon`;
      const add = await ctx.api("POST", `/workspace/memory/${app}/remember`, { text: fact });
      ctx.check("action", add.status === 201, L("the assistant accepts something to remember"), `${add.status}`);
      const otherFact = `${ctx.tag} ${s.surface} keeps recipes`;
      must(await ctx.api("POST", `/workspace/memory/${other}/remember`, { text: otherFact }), "remember (other)");
      // A saved conversation is only ever written after an AI answer (there is
      // no AI here), so it is seeded in the stored shape (shared/ai-memory.ts
      // SavedTurn), as api-rest.memory-clear-conversation does.
      const seed = async (k: string, who: string) => {
        const m = await prefVal(ctx, k);
        const at = new Date(Date.now() - 60_000).toISOString();
        const turns = [{ role: "user", content: `${ctx.tag} ${who}: I slept badly`, at }, { role: "assistant", content: `${ctx.tag} ${who}: what kept you up?`, at }];
        await dbWrite("PATCH", `preferences?key=eq.${enc(k)}&${mine}`, { value: JSON.stringify({ ...m, turns, lastTalked: at }) });
      };
      await seed(key, app);
      await seed(otherKey, other);
      const r0 = await prefVal(ctx, key);
      const raw0 = (await prefRow(ctx, key))?.value;
      const otherBefore = (await prefRow(ctx, otherKey))?.value;
      const mem = (r0?.memories ?? []).find((m: any) => m.text === fact);
      ctx.check("db", r0?.turns?.length === 2 && !!mem && r0?.remember !== false, L("the row holds two turns and the memory"), JSON.stringify(r0).slice(0, 200));

      await goto(s, "/dashboard", "page-dashboard");
      await goto(s, route, "");
      const reloads = watchReloads(s);
      s.problems();
      ctx.check("screen", await seen(vis(s, t(`${testId}-user`)), 15000) && await seen(vis(s, t(`${testId}-assistant`)), 3000), L("the saved conversation is on screen"));
      await sleep(600);
      ctx.check("db", (await prefRow(ctx, key))?.value === raw0, L("opening the assistant writes nothing (Rule 3)"));

      // one tap only arms it
      ctx.step(L("press Start a new conversation once"));
      await press(s, t(`${testId}-new`));
      await sleep(800);
      ctx.same("db", (await prefVal(ctx, key))?.turns?.length, 2, L("one tap only arms it (Rule 8)"));
      ctx.check("screen", /tap again/i.test(await vis(s, t(`${testId}-new`)).innerText().catch(() => "")), L(`the button now reads "Tap again…"`));

      // a dropped clear keeps the conversation, on screen and stored
      const fail = await failOnce(s, "DELETE", new RegExp(`/api/workspace/memory/${app}/conversation$`));
      await press(s, t(`${testId}-new`));
      await sleep(1800);
      await fail.off();
      ctx.check("action", fail.hit(), L("the clear request was dropped"));
      ctx.same("db", (await prefVal(ctx, key))?.turns?.length, 2, L("a dropped clear keeps the stored conversation"));
      ctx.check("screen", await showsText(s, "Couldn't clear the conversation", 5000), L(`the screen says "Couldn't clear the conversation"`));
      ctx.check("screen", await seen(vis(s, t(`${testId}-user`)), 3000), L("the conversation is still on screen"));

      // two taps: cleared
      ctx.step(L("press Start a new conversation, then again"));
      const t0 = Date.now();
      await press(s, t(`${testId}-new`));
      await sleep(400);
      await press(s, t(`${testId}-new`));
      const r1 = await poll(() => prefVal(ctx, key), (v) => Array.isArray(v?.turns) && v.turns.length === 0, 12000);
      ctx.check("action", Array.isArray(r1?.turns) && r1.turns.length === 0, L("the clear was saved"));
      ctx.check("db", JSON.stringify(r1?.memories) === JSON.stringify(r0?.memories), L("every memory is still stored, unchanged"), JSON.stringify(r1?.memories).slice(0, 200));
      const stamp = Date.parse(r1?.clearedAt);
      ctx.check("db", Number.isFinite(stamp) && stamp >= t0 - 5000 && stamp <= Date.now() + 5000, L("the row records when it was cleared (WA13)"), String(r1?.clearedAt));
      ctx.check("db", (await prefRow(ctx, otherKey))?.value === otherBefore, L(`the ${other} assistant's row is exactly what it was`));
      ctx.same("db", await ctx.db.count("preferences", `key=eq.${enc(key)}`), 1, L("still one row for the assistant"));
      ctx.check("screen", await gone(vis(s, t(`${testId}-user`))) && !(await s.page.locator(t(`${testId}-assistant`)).locator("visible=true").count()), L("the conversation leaves the screen without a reload"));
      ctx.check("screen", await seen(vis(s, t(`${testId}-opening`)), 5000), L("the assistant's opening line is shown again"));
      const memBtn = vis(s, t(`button-memory-${app}`));
      await memBtn.waitFor({ timeout: 10000 });
      for (let i = 0; i < 2 && !(await seen(vis(s, t(`memory-panel-${app}`)), i ? 6000 : 500)); i++) await tapIt(s, memBtn);
      ctx.check("screen", !!mem && await seen(vis(s, t(`memory-${mem.id}`)), 8000), L("the memory panel still lists what it remembers"));
      endSurface(ctx, s, L, reloads, await s.overflow());
      if (s.surface === "phone") {
        await s.page.reload();
        await goto(s, route, "");
        await sleep(2500);
        ctx.check("screen", !(await s.page.locator(t(`${testId}-user`)).locator("visible=true").count()), L("after a reload the conversation is still gone"));
      }
    }
  },
});
