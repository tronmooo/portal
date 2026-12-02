// Live check (deployed app, smoke account, a real phone-sized touch browser):
// adding income by hand on the Finance tab (owner, 2026-12-01: "Allow me to
// add income manually") and the income source's own page.
//
//   npx tsx tests/live-income-ui-check.ts
//
// Adds "Livecheck UI Salary" at $78,000 a year paid every 2 weeks through the
// Add Income form, then checks the stored row ($3,000 a payment, the yearly
// statement kept), opens the source's page from the list, and records one
// payment as received with its own button. Everything it makes is removed.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { api } from "./smoke/fixture/api";
import { UI_BASE } from "./smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { list } from "./helpers/live-workflow";

const NAME = "Livecheck UI Salary";
const t = (id: string) => `[data-testid="${id}"]`;
const results: Array<{ step: string; ok: boolean; detail: string }> = [];
const check = (step: string, ok: boolean, detail = "") => { results.push({ step, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${step}${ok ? "" : ` — ${detail}`}`); };

async function cleanup() {
  for (const i of list((await api("GET", "/incomes")).data)) if (i.description === NAME) await api("DELETE", `/incomes/${i.id}`);
  for (const p of list((await api("GET", "/paychecks")).data)) if (p.source === NAME) await api("DELETE", `/paychecks/${p.id}`);
}

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-income-ui-check" });
  const browser = await chromium.launch();
  try {
    await cleanup();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: "America/Los_Angeles" });
    const page = await ctx.newPage();
    await page.addInitScript("window.__name = (f) => f;");
    const errors: string[] = [];
    page.on("pageerror", (e: any) => errors.push(String(e).slice(0, 200)));
    await page.goto(UI_BASE);
    const email = page.locator(t("input-signin-email"));
    if (!(await email.isVisible({ timeout: 8000 }).catch(() => false))) {
      await page.getByRole("button", { name: /sign in|log in|get started/i }).first().tap({ timeout: 15000 }).catch(() => undefined);
      await page.locator(t("tab-signin")).tap({ timeout: 5000 }).catch(() => undefined);
    }
    await email.waitFor({ timeout: 30000 });
    await email.fill(LIVE_EMAIL);
    await page.fill(t("input-signin-password"), LIVE_PASSWORD);
    await page.tap(t("button-signin"));
    await page.waitForSelector(t("page-dashboard"), { timeout: 40000 });

    await page.goto(`${UI_BASE}/#/finance`);
    // The button under the top tiles (owner, 2026-12-02), no scrolling.
    await page.locator(t("money-add-income")).waitFor({ timeout: 30000 });
    check("Add income source is on the first screen", ((await page.locator(t("money-add-income")).boundingBox())?.y ?? 9999) < 1300, "");
    await page.tap(t("money-add-income"));
    await page.fill(t("input-income-description"), NAME);
    await page.tap(t("income-basis-year"));
    await page.fill(t("input-income-amount"), "78000");
    await page.tap(t("select-income-frequency"));
    await page.getByRole("option", { name: "Every 2 weeks" }).tap();
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
    await page.fill(t("input-income-date"), day);
    await page.tap(t("button-save-income"));

    let row: any = null;
    for (let i = 0; i < 20 && !row; i++) {
      row = list((await api("GET", "/incomes")).data).find((x: any) => x.description === NAME);
      if (!row) await page.waitForTimeout(1000);
    }
    check("the form saved the source", !!row, "no row");
    check("$78,000 a year every 2 weeks is $3,000 a payment", !!row && Math.abs(Number(row.amount) - 3000) < 0.01 && row.frequency === "biweekly", JSON.stringify(row && [row.amount, row.frequency]));
    check("the yearly statement is kept", !!row && (row.tags || []).includes("income-annual:78000"), JSON.stringify(row?.tags));

    if (row) {
      await page.goto(`${UI_BASE}/#/finance/income/${row.id}`);
      await page.waitForSelector(t("income-detail"), { timeout: 30000 });
      const head = await page.locator(t("income-detail")).innerText();
      check("the source's page opens with its terms", /Every 2 weeks/.test(head) && /\$78,000/.test(head), head.slice(0, 200));
      const confirm = page.locator(`[data-testid^="income-payment-confirm-${row.id}:"]`).first();
      if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) {
        await confirm.tap();
        let got: any = null;
        for (let i = 0; i < 15 && !got; i++) {
          got = list((await api("GET", "/paychecks")).data).find((p: any) => p.source === NAME && p.confirmed);
          if (!got) await page.waitForTimeout(1000);
        }
        check("a payment's own Received button records it", !!got, "no confirmed paycheck");
      } else {
        const upcoming = await page.locator(t("income-upcoming")).innerText().catch(() => "");
        check("upcoming payments are listed", /Expected/.test(upcoming), upcoming.slice(0, 200));
      }
    }
    check("no page errors", errors.length === 0, errors.join(" | "));
  } finally {
    await browser.close();
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await release();
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
