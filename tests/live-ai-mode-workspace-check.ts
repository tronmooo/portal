// Live check: an AI Mode's look, its chat-first workspace and changing it by
// talking (owner, 2026-11-29; CLAUDE.md AM10–AM14), against a running app
// with the smoke account — the deployed app, or the isolated stack
// (tests/isolated/README.md). Phone width, touch.
//
//   npx tsx tests/live-ai-mode-workspace-check.ts
//
// Works with or without an AI model: without one the builder and the reviser
// answer by their fixed rules, and the checks that need a real reply say they
// were skipped (they are not counted as passes).
//
// It creates modes only, takes the account's gate lock while it writes, and
// deletes everything it made.
import { createRequire } from "node:module";
import { api } from "./smoke/fixture/api";
import { UI_BASE } from "./smoke/fixture/account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";
import { MAX_PINNED_MODES, MODE_SCENES } from "../shared/ai-modes";
import { requireLiveTestAccount } from "./helpers/test-account";

const { chromium } = createRequire(import.meta.url)("playwright");
const t = (id: string) => `[data-testid="${id}"]`;
let failed = 0;
let skipped = 0;
const check = (ok: boolean, label: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failed++; };
const skip = (label: string) => { console.log(`SKIP  ${label}`); skipped++; };
const tag = Math.random().toString(36).slice(2, 6);
const stored = async (id: string) => (await api("GET", "/workspace/modes")).data?.modes?.find((m: any) => m.id === id);

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-ai-mode-workspace-check" });
  const made: string[] = [];
  try {
    // ── The builder gives a mode a look and a greeting; nothing is saved ──
    const before = (await api("GET", "/workspace/modes")).data?.modes ?? [];
    const gen = await api("POST", "/workspace/modes/generate", { description: `An AI mechanic that understands my vehicles and their maintenance history ${tag}` });
    const proposed = gen.data?.mode;
    check(gen.status === 200 && !!proposed?.name, `the builder answers (${gen.status}, by ${gen.data?.by})`);
    check((MODE_SCENES as readonly string[]).includes(proposed?.theme?.scene), `…with a background scene (${proposed?.theme?.scene})`);
    check(typeof proposed?.greeting === "string" && proposed.greeting.length > 10, `…and a greeting of its own ("${String(proposed?.greeting).slice(0, 60)}")`);
    check((proposed?.tabs || []).at(-1)?.kind === "chat" && (proposed?.tabs || []).length >= 3, `…and a workspace of tabs around its chat (${(proposed?.tabs || []).map((x: any) => x.title).join(", ")})`);
    check(((await api("GET", "/workspace/modes")).data?.modes ?? []).length === before.length, "generating saved nothing");

    // ── Save it; the look is stored, and only a valid look is ──
    const mode = { ...proposed, name: `Live Mechanic ${tag}`, greeting: `Which vehicle are we looking at ${tag}?`, access: ["profile", "tasks", "assets"],
      theme: { scene: "grid", accent2: "indigo", motion: "calm", glow: true },
      tabs: [
        { title: "Overview", kind: "overview", widgets: [{ title: "Open tasks", source: "tasks", limit: 4 }] },
        { title: "Patterns", kind: "insights", focus: "What do my open tasks say about my vehicles?" },
        { title: "Chat", kind: "chat" },
      ] };
    const saved = await api("POST", "/workspace/modes", { mode });
    const id = saved.data?.mode?.id || "";
    if (id) made.push(id);
    check(saved.status === 201 && saved.data?.mode?.theme?.scene === "grid" && saved.data?.mode?.greeting === mode.greeting, `saved with its look and greeting (${saved.status})`);
    const bad = await api("PATCH", `/workspace/modes/${id}`, { patch: { theme: { scene: "https://example.com/x.png", accent2: "#f00", motion: "spin", glow: "yes" } } });
    check(bad.ok && (MODE_SCENES as readonly string[]).includes(bad.data?.mode?.theme?.scene) && bad.data.mode.theme.scene !== "https://example.com/x.png", "a look that is not from the fixed sets is dropped, never stored");
    await api("PATCH", `/workspace/modes/${id}`, { patch: { theme: mode.theme } });

    // ── Changing it by talking is a proposal: tabs, look, tone ──
    const rename = await api("POST", "/workspace/modes/revise", { modeId: id, instruction: "Rename the Patterns tab to Habits" });
    const renamedTab = (rename.data?.mode?.tabs || []).find((x: any) => x.title === "Habits");
    check(rename.status === 200 && renamedTab?.id === "patterns", `"Rename the Patterns tab to Habits" keeps the tab and renames it (${rename.status}, by ${rename.data?.by})`);
    check(rename.data?.mode?.name === mode.name, "…and does not rename the mode");
    const look = await api("POST", "/workspace/modes/revise", { modeId: id, instruction: "Make the background look like a sunset" });
    check(look.status === 200 && look.data?.mode?.theme?.scene === "sunset", `"Make the background look like a sunset" proposes the sunset scene (${look.data?.mode?.theme?.scene})`);
    const now = await stored(id);
    check(now?.theme?.scene === "grid" && now?.tabs?.some((x: any) => x.title === "Patterns"), "the stored mode is unchanged until a proposal is applied");

    // ── Said in its own conversation, a wish about the mode comes back beside the reply ──
    const wish = await api("POST", "/workspace/modes/chat", { modeId: id, messages: [{ role: "user", content: "Be more direct with me" }] });
    if (wish.status === 503) skip("no AI model here: the mode's chat (and the change it proposes beside its reply) was not exercised");
    else {
      check(wish.status === 200 && typeof wish.data?.answer === "string", `its chat answers (${wish.status})`);
      check(Array.isArray(wish.data?.proposal?.changes) && wish.data.proposal.changes.length > 0 && wish.data.proposal.mode?.id === id, `"Be more direct with me" comes back with a change to apply (${(wish.data?.proposal?.changes || []).join("; ").slice(0, 120)})`);
      check((await stored(id))?.personality === now?.personality, "…and nothing is written until Apply");
      const talk = await api("POST", "/workspace/modes/chat", { modeId: id, messages: [{ role: "user", content: "I want to focus more on keeping my car reliable." }] });
      check(talk.status === 200 && !talk.data?.proposal, "ordinary conversation proposes no change");
    }

    // ── Five in the main row ──
    for (const m of before.filter((x: any) => x.pinned)) await api("PATCH", `/workspace/modes/${m.id}`, { patch: { pinned: false } });
    const extra: string[] = [];
    for (let i = 0; i < MAX_PINNED_MODES; i++) {
      const r = await api("POST", "/workspace/modes", { mode: { ...mode, name: `Live Pin ${tag} ${i}`, pinned: false } });
      if (r.data?.mode?.id) { extra.push(r.data.mode.id); made.push(r.data.mode.id); }
    }
    let pinnedOk = 0;
    for (const x of extra) if ((await api("PATCH", `/workspace/modes/${x}`, { patch: { pinned: true } })).data?.mode?.pinned === true) pinnedOk++;
    check(pinnedOk === MAX_PINNED_MODES, `${MAX_PINNED_MODES} modes pin`);
    const sixth = await api("PATCH", `/workspace/modes/${id}`, { patch: { pinned: true } });
    check(sixth.status === 409 && /Unpin one first/.test(JSON.stringify(sixth.data)), `a sixth pin is refused with the reason (${sixth.status})`);
    check((await stored(id))?.pinned === false, "…and nothing was written");
    await api("PATCH", `/workspace/modes/${extra[0]}`, { patch: { pinned: false } });
    check((await api("PATCH", `/workspace/modes/${id}`, { patch: { pinned: true } })).data?.mode?.pinned === true, "unpinning one makes room");

    // ── Phone, touch ──
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: "America/Los_Angeles" });
      const page = await ctx.newPage();
      await page.addInitScript("window.__name = (f) => f;");
      const errors: string[] = [];
      page.on("pageerror", (e: any) => errors.push(String(e).slice(0, 200)));
      const writes: string[] = [];
      page.on("request", (r: any) => { if (r.method() !== "GET" && /\/api\//.test(r.url()) && !/\/api\/auth\//.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
      await page.goto(UI_BASE);
      const email = page.locator(t("input-signin-email"));
      if (!(await email.isVisible({ timeout: 8000 }).catch(() => false))) {
        await page.getByRole("button", { name: /sign in|log in|get started/i }).first().tap({ timeout: 15000 }).catch(() => undefined);
        await page.locator(t("tab-signin")).tap({ timeout: 5000 }).catch(() => undefined);
      }
      await email.waitFor({ timeout: 30000 });
      await email.fill(LIVE_EMAIL);
      await requireLiveTestAccount(); // a test account, or the run stops
      await page.fill(t("input-signin-password"), LIVE_PASSWORD);
      await page.tap(t("button-signin"));
      await page.waitForSelector(t("page-dashboard"), { timeout: 40000 });

      // The main row draws five pinned modes; More holds Create Your Own AI.
      await page.goto(`${UI_BASE}/#/chat`);
      await page.waitForSelector(t(`button-ai-mode-${id}`), { timeout: 30000 });
      check(await page.locator('[data-testid^="button-ai-mode-"]').count() === MAX_PINNED_MODES, `the main AI row shows ${MAX_PINNED_MODES} pinned modes`);
      await page.tap(t("button-modes-more"));
      await page.waitForSelector(t("modes-sheet-describe"), { timeout: 15000 });
      check(await page.locator(t(`modes-sheet-open-${extra[0]}`)).count() === 1, "More lists a mode that is not pinned");
      writes.length = 0;
      await page.fill(t("modes-sheet-describe"), `An AI that teaches me Spanish through conversations ${tag}`);
      await page.tap(t("modes-sheet-create"));
      await page.waitForSelector(t("mode-review-hero"), { timeout: 60000 });
      check(/Spanish|Teaches|Learning/i.test(await page.locator(t("mode-review-hero")).innerText()), "Create Your Own AI builds a mode from the description, for review");
      check(writes.filter((w) => !/\/modes\/generate$/.test(w)).length === 0, `…and saves nothing (${writes.join(", ") || "no writes"})`);
      check(await page.locator(t("mode-appearance")).count() === 1 && await page.locator(t("mode-greeting")).count() === 1, "the review offers its appearance and its greeting to change");

      // The mode opens on its conversation, wearing its look.
      await page.goto(`${UI_BASE}/#/workspace/mode/${id}`);
      await page.waitForSelector(t("mode-hero-name"), { timeout: 30000 });
      writes.length = 0;
      check((await page.locator(t("mode-hero-name")).innerText()).includes(`Live Mechanic ${tag}`), "the header is the mode's hero, with its name");
      check(await page.locator(t("workspace-header")).getAttribute("data-scene") === "grid", "…drawn with its scene");
      const tabs = (await page.getByRole("tab").allInnerTexts()).map((x: string) => x.trim());
      check(tabs[0] === "Chat" && tabs.slice(-2).join(",") === "Memory,Settings" && tabs.includes("Overview") && tabs.includes("Patterns"), `Chat leads; its own tabs, then Memory and Settings (${tabs.join(", ")})`);
      check(await page.locator(t("workspace-tab-chat")).getAttribute("aria-selected") === "true", "it opens on its conversation");
      await page.waitForSelector(t("mode-chat-opening"), { timeout: 20000 });
      check((await page.locator(t("mode-chat-opening")).innerText()).includes(`Which vehicle are we looking at ${tag}?`), "the conversation begins with the mode's own greeting");
      check(await page.locator(t("mode-chat-suggestion")).count() === 0, "no shortcut buttons in the conversation");
      const heroBox = await page.locator(t("workspace-header")).boundingBox();
      const inputBox = await page.locator(t("mode-chat-input")).boundingBox();
      check(!!heroBox && !!inputBox && heroBox.height < 220 && inputBox.y + inputBox.height <= 844 + 1, `the hero leaves the screen to the chat (hero ${Math.round(heroBox?.height ?? 0)}px), and the box is on screen`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "nothing scrolls sideways");

      // Memory is a tab of its own.
      await page.tap(t("workspace-tab-__memory"));
      await page.waitForSelector(t(`memory-panel-mode-${id}`), { timeout: 20000 });
      check(await page.locator(t("mode-memory-error")).count() === 0, "the Memory tab shows what the mode remembers");
      // The Overview is a dashboard of the person's own figures — only for what this mode may read.
      await page.tap(t("workspace-tab-overview"));
      await page.waitForSelector(t("mode-about"), { timeout: 15000 });
      await page.waitForSelector(t("mode-glance-tasks"), { timeout: 20000 });
      check(true, "the Overview shows the person's tasks at a glance (this mode reads tasks)");
      check(await page.locator(t("mode-kpi-spending")).count() === 0 && await page.locator(t("mode-glance-bills")).count() === 0, "…and no money: this mode may not read finance");
      check(await page.locator(t("mode-prompt")).count() === 0, "no stored prompts on the Overview");
      // An analysis tab fills itself: findings, or (with no AI model) the reason and a retry — never a blank page behind an Analyze button.
      await page.tap(t("workspace-tab-patterns"));
      await page.waitForSelector(`${t("mode-insights-items-patterns")}, ${t("mode-insights-empty-patterns")}, ${t("mode-insights-error-patterns")}`, { timeout: 90000 });
      const analysis = await page.locator(t("mode-insights-patterns")).innerText();
      check(!/\bAnalyze\b/.test(analysis), "the analysis tab has no Analyze button to press first");
      if (await page.locator(t("mode-insights-error-patterns")).count()) skip("no AI model here: the analysis tab showed its error and retry; its findings were not exercised");
      else {
        check(await page.locator(t("mode-insights-when-patterns")).count() === 1, "…its findings are there on opening, dated");
        if (await page.locator(t("mode-insight-discuss")).count()) {
          await page.locator(t("mode-insight-discuss")).first().tap();
          await page.waitForSelector(t("mode-chat-user"), { timeout: 15000 });
          check(await page.locator(t("workspace-tab-chat")).getAttribute("aria-selected") === "true", "a finding can be taken into the conversation");
        }
      }
      const tabWrites = writes.filter((w) => !/\/modes\/(insights|chat)$/.test(w));
      check(tabWrites.length === 0, `walking through its tabs writes none of the person's records (${tabWrites.join(", ") || "no writes"})`);

      // Appearance: seen at once, written by Save.
      await page.tap(t("workspace-tab-__settings"));
      await page.waitForSelector(t("mode-scene-ember"), { timeout: 15000 });
      await page.tap(t("mode-scene-ember"));
      check(await page.locator(t("workspace-header")).getAttribute("data-scene") === "ember", "a background picked in Settings shows in the hero at once");
      check((await stored(id))?.theme?.scene === "grid", "…and is not written yet");
      await page.tap(t("mode-settings-save"));
      let savedScene = "";
      for (let i = 0; i < 20 && savedScene !== "ember"; i++) { await page.waitForTimeout(500); savedScene = (await stored(id))?.theme?.scene; }
      check(savedScene === "ember", "Save writes it to the mode");

      // The strip hops to another pinned mode.
      await page.tap(t(`mode-strip-${extra[1]}`));
      await page.waitForFunction((name: string) => document.querySelector('[data-testid="mode-hero-name"]')?.textContent?.includes(name), `Live Pin ${tag} 1`, { timeout: 20000 });
      check(true, "the strip opens another pinned mode");
      check(await page.locator(t("workspace-tab-chat")).getAttribute("aria-selected") === "true", "…which opens on its own conversation");
      check(errors.length === 0, `no page errors (${errors.join(" | ").slice(0, 200)})`);
    } finally { await browser.close(); }

    // Put the pins the account had back.
    for (const m of before.filter((x: any) => x.pinned)) { for (const x of made) await api("PATCH", `/workspace/modes/${x}`, { patch: { pinned: false } }); await api("PATCH", `/workspace/modes/${m.id}`, { patch: { pinned: true } }); }
  } finally {
    for (const id of made) await api("DELETE", `/workspace/modes/${id}`);
    const left = ((await api("GET", "/workspace/modes")).data?.modes ?? []).filter((m: any) => made.includes(m.id));
    check(left.length === 0, "everything it made is deleted");
    await release();
  }
  console.log(failed ? `\n${failed} FAILED` : `\nALL PASS${skipped ? ` (${skipped} skipped — see SKIP lines)` : ""}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
