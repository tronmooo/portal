// Records one tutorial on the real app: signs in as the smoke account, runs
// the plan's steps in a real Chromium with a drawn cursor and highlights,
// captures every frame the browser paints (CDP screencast), speaks each step
// with the narrator, then reloads and checks that what was saved is really
// there. Nothing in the capture is drawn by the Studio except the cursor,
// the highlight ring and its label.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UI_BASE } from "../tests/smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "../tests/helpers/live-account";
import { OVERLAY_SCRIPT } from "./overlay";
import { actionLabel, describeTarget, type PlanStep, type StepTarget, type TutorialPlan } from "./lib/plan";
import { bestInventoryMatch, type InventoryItem } from "./lib/ground";
import { windowEnd, type StepWindow } from "./lib/timeline";
import type { Narrator } from "./tts";
import type { Backend } from "./backend";

const req = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return req("playwright"); } catch { return req("/opt/node-tools/node_modules/playwright"); }
})();

export interface Frame { path: string; t: number }
export interface StepRecord {
  index: number; action: string; narration: string; target: string;
  ok: boolean; note?: string; grounded?: string; start?: number; end?: number;
}
export interface VerifyCheck { text: string; onScreen: boolean; inSearch: boolean | null }
export interface Recording {
  frames: Frame[];
  windows: StepWindow[];
  steps: StepRecord[];
  narration: Record<string, { wav: string; ms: number; text: string }>;
  verify: { ok: boolean; checks: VerifyCheck[]; reloaded: boolean } | null;
  width: number; height: number;
  introFrame?: string; outroFrame?: string; thumbFrame?: string;
}

export class StepFailed extends Error {
  constructor(message: string, public visible: InventoryItem[]) { super(message); }
}

export interface RecordOptions {
  work: string;
  narrator: Narrator;
  backend: Backend;
  log: (msg: string) => void;
  progress: (pct: number, stage: string) => Promise<void>;
  /** Optional: pick an element for a step the locators could not find. */
  repair?: (step: PlanStep, visible: InventoryItem[]) => Promise<number | null>;
  voice?: string;
}

const SURFACES = {
  desktop: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, hasTouch: false, isMobile: false },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

async function signIn(browser: any, surface: keyof typeof SURFACES): Promise<any> {
  const ctx = await browser.newContext({ ...SURFACES[surface], timezoneId: "America/Los_Angeles" });
  const page = await ctx.newPage();
  await page.goto(UI_BASE);
  const email = page.locator('[data-testid="input-signin-email"]');
  if (!(await email.isVisible({ timeout: 8000 }).catch(() => false))) {
    await page.getByRole("button", { name: /sign in|log in|get started/i }).first().click({ timeout: 15000 }).catch(() => undefined);
    await page.locator('[data-testid="tab-signin"]').click({ timeout: 5000 }).catch(() => undefined);
  }
  await email.waitFor({ timeout: 30000 });
  for (let attempt = 0; ; attempt++) {
    await email.fill(LIVE_EMAIL);
    await page.fill('[data-testid="input-signin-password"]', LIVE_PASSWORD);
    await page.locator('[data-testid="button-signin"]').locator("visible=true").first().click();
    const outcome = await Promise.race([
      page.waitForSelector('[data-testid="page-dashboard"]', { timeout: 30000 }).then(() => "in"),
      page.getByText(/too many attempts/i).first().waitFor({ timeout: 30000 }).then(() => "limited"),
    ]);
    if (outcome === "in") break;
    if (attempt >= 3) throw new Error("sign-in still rate limited after 4 tries");
    await page.waitForTimeout(65000);
  }
  const state = await ctx.storageState();
  await ctx.close();
  return state;
}

/** Visible controls, each tagged data-studio-idx so a pick can be clicked. */
export async function visibleControls(page: any, limit = 140): Promise<InventoryItem[]> {
  return page.evaluate((max: number) => {
    const sel = 'button,a[href],input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=switch],[role=checkbox],[role=combobox],[contenteditable=true],[data-testid]';
    const out: any[] = [];
    let n = 0;
    for (const el of Array.from(document.querySelectorAll(sel)) as HTMLElement[]) {
      if (out.length >= max) break;
      if (el.closest("#__studio_overlay")) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight * 2.5) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) < 0.05) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "combobox" : tag === "textarea" || tag === "input" ? "textbox" : el.isContentEditable ? "textbox" : "generic");
      const name = (el.getAttribute("aria-label") || (el.innerText || "").trim().split("\n")[0] || el.getAttribute("title") || (el as HTMLInputElement).value || "").slice(0, 80);
      const placeholder = el.getAttribute("placeholder") || undefined;
      const testId = el.getAttribute("data-testid") || undefined;
      if (!name && !placeholder && !testId) continue;
      // A bare data-testid wrapper with a long text body is a region, not a control.
      if (role === "generic" && !testId) continue;
      el.setAttribute("data-studio-idx", String(n));
      out.push({ idx: n++, role, name, placeholder, testId });
    }
    return out;
  }, limit);
}

async function firstVisible(cands: any[], nth: number): Promise<any | null> {
  for (const c of cands) {
    const vis = c.locator("visible=true");
    if ((await vis.count().catch(() => 0)) > nth) return vis.nth(nth);
  }
  return null;
}

function candidates(page: any, t: StepTarget): any[] {
  const out: any[] = [];
  if (t.testId) out.push(page.getByTestId(t.testId));
  if (t.role && t.name) { out.push(page.getByRole(t.role, { name: t.name, exact: true })); out.push(page.getByRole(t.role, { name: t.name })); }
  if (t.label) out.push(page.getByLabel(t.label, { exact: true }), page.getByLabel(t.label));
  if (t.placeholder) out.push(page.getByPlaceholder(t.placeholder, { exact: true }), page.getByPlaceholder(t.placeholder));
  if (t.name && !t.role) {
    for (const role of ["button", "link", "tab", "menuitem", "textbox", "combobox", "option"]) out.push(page.getByRole(role, { name: t.name, exact: true }));
    out.push(page.getByRole("button", { name: t.name }), page.getByRole("link", { name: t.name }));
  }
  if (t.text) out.push(page.getByText(t.text, { exact: true }), page.getByText(t.text));
  if (t.name) out.push(page.getByText(t.name, { exact: true }));
  return out;
}

export async function ground(page: any, step: PlanStep, opts: Pick<RecordOptions, "repair" | "log">, timeoutMs = 9000): Promise<{ loc: any; how: string }> {
  const t = step.target!;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const loc = await firstVisible(candidates(page, t), t.nth ?? 0);
    if (loc) return { loc, how: "locator" };
    await sleep(400);
  }
  const visible = await visibleControls(page);
  const fuzzy = bestInventoryMatch(t, visible);
  if (fuzzy) return { loc: page.locator(`[data-studio-idx="${fuzzy.item.idx}"]`).first(), how: `closest match "${fuzzy.item.name}" (${fuzzy.score.toFixed(2)})` };
  if (opts.repair) {
    const pick = await opts.repair(step, visible).catch((e) => { opts.log(`repair failed: ${String(e).slice(0, 120)}`); return null; });
    const item = pick === null ? undefined : visible.find((v) => v.idx === pick);
    if (item) return { loc: page.locator(`[data-studio-idx="${item.idx}"]`).first(), how: `model pick "${item.name}"` };
  }
  throw new StepFailed(`could not find ${describeTarget(t)} on ${await page.evaluate(() => location.hash || "/")}`, visible);
}

export async function record(plan: TutorialPlan, opts: RecordOptions): Promise<Recording> {
  const { work, narrator, log } = opts;
  const framesDir = path.join(work, "frames");
  const audioDir = path.join(work, "audio");
  mkdirSync(framesDir, { recursive: true });
  mkdirSync(audioDir, { recursive: true });
  const surface = SURFACES[plan.surface];
  const width = surface.viewport.width * surface.deviceScaleFactor;
  const height = surface.viewport.height * surface.deviceScaleFactor;

  const narration: Recording["narration"] = {};
  const speak = async (key: string, text: string) => {
    if (!text) return { wav: "", ms: 0 };
    const s = await narrator.say(text, path.join(audioDir, `${key}.wav`), opts.voice);
    narration[key] = { ...s, text };
    return s;
  };
  // The title card's line first: it doubles as the engine's warm-up.
  await speak("intro", plan.intro);
  await opts.progress(12, "Signing in to portol.me");

  const browser = await chromium.launch({ args: ["--disable-dev-shm-usage", "--font-render-hinting=none"] });
  const frames: Frame[] = [];
  const windows: StepWindow[] = [];
  const steps: StepRecord[] = [];
  let verify: Recording["verify"] = null;
  let introFrame: string | undefined, thumbFrame: string | undefined;
  try {
    const state = await signIn(browser, plan.surface);
    const ctx = await browser.newContext({ ...surface, storageState: state, timezoneId: "America/Los_Angeles", colorScheme: "light", reducedMotion: "no-preference" });
    if (plan.surface === "phone") await ctx.addInitScript("window.__studioTouch = true;");
    await ctx.addInitScript("window.__name = (f) => f;");
    await ctx.addInitScript(OVERLAY_SCRIPT);
    const page = await ctx.newPage();
    let inflight = 0;
    page.on("request", (r: any) => { if (r.url().includes("/api/")) inflight++; });
    const done = (r: any) => { if (r.url().includes("/api/")) inflight = Math.max(0, inflight - 1); };
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    const settle = async (maxMs = 3500) => {
      const until = Date.now() + maxMs;
      let quietSince = Date.now();
      while (Date.now() < until) {
        if (inflight > 0) quietSince = Date.now();
        if (Date.now() - quietSince > 500) return;
        await sleep(100);
      }
    };

    await page.goto(`${UI_BASE}/#${plan.startRoute}`);
    await page.waitForLoadState("domcontentloaded");
    await settle(8000);
    await page.waitForTimeout(800);

    // Every painted frame, timestamped against the capture's own clock.
    const cdp = await ctx.newCDPSession(page);
    const t0 = Date.now();
    let n = 0;
    cdp.on("Page.screencastFrame", async (ev: any) => {
      const file = path.join(framesDir, `f${String(n++).padStart(6, "0")}.jpg`);
      writeFileSync(file, Buffer.from(ev.data, "base64"));
      const at = typeof ev.metadata?.timestamp === "number" ? ev.metadata.timestamp * 1000 - t0 : Date.now() - t0;
      frames.push({ path: file, t: Math.max(0, at) });
      await cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => undefined);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 90, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    const now = () => Date.now() - t0;

    let cx = surface.viewport.width * 0.6, cy = surface.viewport.height * 0.55;
    await page.mouse.move(cx, cy);
    await sleep(400);
    introFrame = frames[frames.length - 1]?.path;

    const glide = async (x: number, y: number, ms = 700) => {
      if (plan.surface === "phone") { await page.evaluate(([a, b]: number[]) => (window as any).__studio?.moveTo(a, b), [x, y]); cx = x; cy = y; return; }
      const sx = cx, sy = cy, start = Date.now();
      for (;;) {
        const k = Math.min(1, (Date.now() - start) / ms);
        const e = ease(k);
        await page.mouse.move(sx + (x - sx) * e, sy + (y - sy) * e);
        if (k >= 1) break;
        await sleep(16);
      }
      cx = x; cy = y;
    };
    const highlight = async (loc: any, label: string) => {
      const box = await loc.boundingBox();
      if (!box) return null;
      await page.evaluate(([b, l]: [any, string]) => (window as any).__studio?.highlight(b, l), [box, label]);
      return box;
    };
    const clearHighlight = () => page.evaluate(() => (window as any).__studio?.clear()).catch(() => undefined);

    const total = plan.steps.length + (plan.verify ? 1 : 0);
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      await opts.progress(15 + Math.round((50 * i) / total), `Recording step ${i + 1} of ${plan.steps.length}`);
      const rec: StepRecord = { index: i, action: step.action, narration: step.narration, target: describeTarget(step.target), ok: false };
      steps.push(rec);
      const spoken = await speak(String(i), step.narration);
      // Find the control and bring it on screen before the step's window opens.
      let loc: any = null;
      if (step.target && step.action !== "wait" && step.action !== "verify") {
        const g = await ground(page, step, opts);
        loc = g.loc;
        rec.grounded = g.how;
        await loc.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
        await sleep(250);
      }
      await clearHighlight();
      const start = now();
      const label = actionLabel(step);
      switch (step.action) {
        case "goto":
          await page.evaluate((r: string) => { location.hash = r; }, step.route!);
          await settle(6000);
          break;
        case "click": case "hover": case "fill": case "select": {
          const box = await loc.boundingBox();
          if (!box) throw new StepFailed(`${describeTarget(step.target)} has no position on screen`, []);
          await glide(box.x + box.width / 2, box.y + box.height / 2);
          await highlight(loc, label);
          await sleep(520);
          if (step.action === "click") {
            await (plan.surface === "phone" ? loc.tap({ timeout: 8000 }) : loc.click({ timeout: 8000 }));
          } else if (step.action === "fill") {
            await (plan.surface === "phone" ? loc.tap({ timeout: 8000 }) : loc.click({ timeout: 8000 }));
            await loc.fill("").catch(() => undefined);
            const v = step.value ?? "";
            await loc.pressSequentially(v, { delay: Math.max(18, Math.min(55, Math.round(2600 / Math.max(1, v.length)))) });
          } else if (step.action === "select") {
            const tag = await loc.evaluate((el: Element) => el.tagName.toLowerCase());
            if (tag === "select") await loc.selectOption({ label: step.value! }).catch(() => loc.selectOption(step.value!));
            else {
              await loc.click({ timeout: 8000 });
              await page.getByRole("option", { name: step.value! }).or(page.getByText(step.value!, { exact: true })).locator("visible=true").first().click({ timeout: 8000 });
            }
          }
          await settle();
          if (step.action !== "hover") await clearHighlight();
          break;
        }
        case "press":
          await page.keyboard.press(step.key!);
          await settle();
          break;
        case "scroll": {
          const parts = 12;
          for (let k = 0; k < parts; k++) { await page.mouse.wheel(0, (step.amount ?? 400) / parts); await sleep(30); }
          await settle(1500);
          break;
        }
        case "wait": case "verify": {
          const want = step.expectText ?? step.target?.text ?? step.target?.name ?? "";
          const found = step.target ? (await ground(page, step, opts, 12000)).loc : page.getByText(want).locator("visible=true").first();
          await found.waitFor({ timeout: 12000 });
          await found.scrollIntoViewIfNeeded().catch(() => undefined);
          await highlight(found, step.action === "verify" ? `✓ ${want}` : "");
          break;
        }
      }
      if (step.expectText && step.action !== "wait" && step.action !== "verify") {
        const seen = await page.getByText(step.expectText).locator("visible=true").first().waitFor({ timeout: 10000 }).then(() => true, () => false);
        if (!seen) throw new StepFailed(`after this step, "${step.expectText}" never appeared`, await visibleControls(page));
      }
      const end = windowEnd(start, now(), spoken.ms);
      while (now() < end) await sleep(40);
      rec.ok = true; rec.start = start; rec.end = end;
      windows.push({ index: i, start, end, narrationMs: spoken.ms, title: label || step.narration.slice(0, 60) });
      log(`step ${i + 1}: ${step.action} ${rec.target} ok${rec.grounded && rec.grounded !== "locator" ? ` (${rec.grounded})` : ""}`);
    }
    await clearHighlight();
    thumbFrame = frames[frames.length - 1]?.path;

    if (plan.verify) {
      await opts.progress(68, "Reloading to verify what was saved");
      const text = plan.verify.narration || "Now let's reload the page and make sure everything was really saved.";
      const spoken = await speak("verify", text);
      const start = now();
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      await settle(5000);
      if (plan.verify.route) { await page.evaluate((r: string) => { location.hash = r; }, plan.verify.route); await settle(6000); }
      const checks: VerifyCheck[] = [];
      for (const t of plan.verify.expectText) {
        const loc = page.getByText(t).locator("visible=true").first();
        const onScreen = await loc.waitFor({ timeout: 12000 }).then(() => true, () => false);
        if (onScreen) {
          await loc.scrollIntoViewIfNeeded().catch(() => undefined);
          const box = await loc.boundingBox();
          if (box) await glide(box.x + Math.min(box.width / 2, 60), box.y + box.height / 2, 500);
          await highlight(loc, `✓ Saved: ${t}`);
          await sleep(900);
        }
        let inSearch: boolean | null = null;
        const r = await opts.backend.app(`/search?q=${encodeURIComponent(t)}`).catch(() => null);
        if (r && r.ok) {
          const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.results) ? r.data.results : null;
          inSearch = rows ? rows.length > 0 : null;
        }
        checks.push({ text: t, onScreen, inSearch });
        log(`verify "${t}": on screen ${onScreen ? "yes" : "NO"}, search ${inSearch === null ? "n/a" : inSearch ? "yes" : "no"}`);
      }
      const end = windowEnd(start, now(), spoken.ms);
      while (now() < end) await sleep(40);
      windows.push({ index: plan.steps.length, start, end, narrationMs: spoken.ms, title: "Verify after reload" });
      verify = { ok: checks.every((c) => c.onScreen), checks, reloaded: true };
      if (verify.ok) thumbFrame = frames[frames.length - 1]?.path ?? thumbFrame;
    }
    await sleep(300);
    await cdp.send("Page.stopScreencast").catch(() => undefined);
    await ctx.close();
  } finally {
    await browser.close().catch(() => undefined);
  }
  await speak("outro", plan.outro);
  if (!frames.length) throw new Error("the browser produced no frames");
  return { frames, windows, steps, narration, verify, width, height, introFrame, outroFrame: thumbFrame, thumbFrame };
}
