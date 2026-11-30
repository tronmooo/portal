// What the planner may point at: for each main screen of the app, the
// controls a person can see there (role, name, test id), captured from the
// deployed app as the smoke account. Read-only: it opens screens and lists
// controls, and never presses anything.
import { createRequire } from "node:module";
import { UI_BASE } from "../tests/smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "../tests/helpers/live-account";
import { visibleControls } from "./recorder";

const req = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return req("playwright"); } catch { return req("/opt/node-tools/node_modules/playwright"); }
})();

export const MAP_ROUTES = [
  "/dashboard", "/chat", "/tasks", "/calendar", "/finance", "/trackers", "/habits", "/goals", "/journal",
  "/wellness", "/linked", "/profiles/list", "/artifacts", "/settings", "/workspace/notes", "/workspace/modes",
];

type Control = { role: string; name: string; testId?: string; placeholder?: string };
const slim = (items: Control[]) => items
  // A row's own id (a uuid in its test id) only names that one record.
  .filter((i) => !(i.role === "generic" && /[0-9a-f]{8}-[0-9a-f]{4}-/.test(i.testId || "")))
  .map(({ role, name, testId, placeholder }) => ({ role, name, ...(testId ? { testId } : {}), ...(placeholder ? { placeholder } : {}) }));

/** Buttons that only OPEN a form (opening writes nothing — CLAUDE.md Rule 3). */
const OPENS_FORM = /^(\+\s*)?(new|add|create)\b/i;

export async function captureUiMap(): Promise<{ base: string; capturedAt: string; routes: Record<string, Control[]>; forms: Record<string, Control[]> }> {
  const browser = await chromium.launch();
  const routes: Record<string, Control[]> = {};
  const forms: Record<string, Control[]> = {};
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, timezoneId: "America/Los_Angeles" });
    const page = await ctx.newPage();
    await page.addInitScript("window.__name = (f) => f;");
    await page.goto(UI_BASE);
    const email = page.locator('[data-testid="input-signin-email"]');
    if (!(await email.isVisible({ timeout: 8000 }).catch(() => false))) {
      await page.getByRole("button", { name: /sign in|log in|get started/i }).first().click({ timeout: 15000 }).catch(() => undefined);
    }
    await email.fill(LIVE_EMAIL, { timeout: 30000 });
    await page.fill('[data-testid="input-signin-password"]', LIVE_PASSWORD);
    await page.locator('[data-testid="button-signin"]').locator("visible=true").first().click();
    await page.waitForSelector('[data-testid="page-dashboard"]', { timeout: 40000 });
    for (const route of MAP_ROUTES) {
      await page.goto(`${UI_BASE}/#${route}`);
      await page.waitForTimeout(3500);
      const items = await visibleControls(page, 90);
      routes[route] = slim(items);
      // What the route's "New …" / "Add …" forms contain, opened and closed again.
      const openers = items.filter((i) => i.role === "button" && i.testId && OPENS_FORM.test(i.name)).slice(0, 3);
      for (const o of openers) {
        try {
          await page.locator(`[data-testid="${o.testId}"]`).locator("visible=true").first().click({ timeout: 4000 });
          const dialog = page.locator('[role="dialog"]').locator("visible=true").first();
          if (!(await dialog.isVisible({ timeout: 3000 }).catch(() => false))) { await page.keyboard.press("Escape"); continue; }
          await page.waitForTimeout(600);
          // visibleControls tags what it lists; keep the ones inside the dialog.
          const all = await visibleControls(page, 160);
          const keep = new Set(await dialog.evaluate((d: Element) => Array.from(d.querySelectorAll("[data-studio-idx]")).map((e) => Number(e.getAttribute("data-studio-idx")))));
          forms[`${route} → ${o.name} (#${o.testId})`] = slim(all.filter((i) => keep.has(i.idx)));
          await page.keyboard.press("Escape");
          await page.waitForTimeout(500);
        } catch { await page.keyboard.press("Escape").catch(() => undefined); }
      }
    }
  } finally {
    await browser.close();
  }
  return { base: UI_BASE, capturedAt: new Date().toISOString(), routes, forms };
}
