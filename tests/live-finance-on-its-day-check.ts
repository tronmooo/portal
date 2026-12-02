// Live check (deployed app, smoke account, a phone-sized touch browser): the
// Finance tab's money counts ON ITS DAY over the period picked (owner,
// 2026-12-02), and a down payment is spending.
//
//   npx tsx tests/live-finance-on-its-day-check.ts
//
// 1. An expected paycheck dated later this month is NOT in this month's income
//    (it is "still to come"); one dated today IS (assumed received).
// 2. The paycheck with no source is listed in the Income popup and deleted
//    there with two taps; the figure drops with it.
// 3. The period chips change the figures (all time ≥ this month).
// 4. A vehicle bought for $8,500 with a $6,500 loan suggests a $2,000 down
//    payment; recording it adds $2,000 to this month's spending.
// Everything it makes is named "Livecheck OnDay …" and removed.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { api } from "./smoke/fixture/api";
import { UI_BASE } from "./smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { list } from "./helpers/live-workflow";

const TZ = "America/Los_Angeles";
const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const lastDay = (() => { const [y, m] = today.split("-").map(Number); return `${today.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`; })();
const P = "Livecheck OnDay";
const t = (id: string) => `[data-testid="${id}"]`;
const results: Array<{ step: string; ok: boolean; detail: string }> = [];
const check = (step: string, ok: boolean, detail = "") => { results.push({ step, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${step}${ok ? "" : ` — ${detail}`}`); };
const snapshot = async () => (await api("GET", "/dashboard-enhanced")).data?.financeSnapshot?.cashFlow;

async function cleanup() {
  for (const p of list((await api("GET", "/paychecks")).data)) if (String(p.source || "").startsWith(P)) await api("DELETE", `/paychecks/${p.id}`);
  for (const e of list((await api("GET", "/expenses")).data)) if (String(e.description || "").includes(P)) await api("DELETE", `/expenses/${e.id}`);
  for (const p of list((await api("GET", "/profiles")).data)) if (String(p.name || "").startsWith(P)) await api("DELETE", `/profiles/${p.id}`);
}

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-finance-on-its-day-check" });
  const browser = await chromium.launch();
  try {
    await cleanup();
    const before = await snapshot();
    check("the snapshot carries the month's cash flow", before && typeof before.in === "number", JSON.stringify(before));

    // 1. Later this month: still to come, not income.
    if (lastDay > today) {
      await api("POST", "/paychecks", { source: `${P} Later`, amount: 777, expected_date: lastDay });
      const s = await snapshot();
      check("a pay day later this month is not income yet", Math.abs(s.in - before.in) < 0.01 && Math.abs(s.comingInTotal - before.comingInTotal - 777) < 0.01, JSON.stringify([before, s]));
    }
    // Today: assumed received.
    await api("POST", "/paychecks", { source: `${P} Today`, amount: 2000, expected_date: today });
    const s2 = await snapshot();
    check("a pay day today is income, assumed received", Math.abs(s2.assumedIn - before.assumedIn - 2000) < 0.01 && Math.abs(s2.in - before.in - 2000) < 0.01, JSON.stringify([before, s2]));

    // 2. The Income popup lists it and deletes it with two taps.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: TZ });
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
    await page.waitForSelector(t("finance-period"), { timeout: 30000 });
    check("the period chips are on the Finance tab", await page.locator(t("finance-period-all")).isVisible());
    check("no More block", (await page.locator(t("finance-toggle-more")).count()) === 0);

    await page.tap(t("money-income"));
    await page.waitForSelector(t("popup-income"), { timeout: 15000 });
    await page.locator(t("income-ledger")).filter({ hasText: `${P} Today` }).waitFor({ timeout: 15000 }).catch(() => undefined);
    const ledger = await page.locator(t("income-ledger")).innerText();
    check("the popup lists the paycheck that came in today", ledger.includes(`${P} Today`) && /Entered on its own/.test(ledger), ledger.slice(0, 300));
    if (lastDay > today) {
      const coming = await page.locator(t("income-coming-list")).innerText().catch(() => "");
      check("the later paycheck is under still to come", coming.includes(`${P} Later`), coming.slice(0, 300));
    }
    const pc = list((await api("GET", "/paychecks")).data).find((p: any) => p.source === `${P} Today`);
    const del = page.locator(t(`income-payment-delete-paycheck:${pc?.id}`));
    // Two taps as a finger makes them: the button ignores a second tap that
    // lands in the same instant (useConfirmArm).
    await del.tap();
    await page.waitForTimeout(400);
    await del.tap();
    let gone = false;
    for (let i = 0; i < 15 && !gone; i++) {
      gone = !list((await api("GET", "/paychecks")).data).some((p: any) => p.source === `${P} Today`);
      if (!gone) await page.waitForTimeout(1000);
    }
    check("deleted from the popup with two taps", gone);
    const s3 = await snapshot();
    check("the figure drops with it", Math.abs(s3.in - before.in) < 0.01, JSON.stringify([before, s3]));
    await page.keyboard.press("Escape").catch(() => undefined);

    // 3. Periods.
    await page.goto(`${UI_BASE}/#/finance`);
    await page.waitForSelector(t("finance-period"), { timeout: 30000 });
    const readIncome = async () => Number(((await page.locator(t("money-income")).innerText()).match(/\$[\d,]+(\.\d+)?/)?.[0] || "$0").replace(/[$,]/g, ""));
    await page.tap(t("finance-period-month"));
    const month = await readIncome();
    await page.tap(t("finance-period-all"));
    await page.waitForTimeout(500);
    const all = await readIncome();
    check("All time is at least this month", all >= month, `${month} vs ${all}`);
    check("no page errors", errors.length === 0, errors.join(" | "));

    // 4. Down payment.
    const moto = (await api("POST", "/profiles", { type: "vehicle", name: `${P} Motorcycle`, fields: { purchasePrice: 8500 } })).data;
    await api("POST", "/profiles", { type: "liability", type_key: "auto_loan", name: `${P} Loan`, parentProfileId: moto.id, fields: { balance: 6500, originalBalance: 6500, interestRate: 7, _interestRateUnit: "percent" } });
    const sug = (await api("GET", `/assets/${moto.id}/purchase-payment`)).data;
    check("suggests the $2,000 down payment", sug?.suggested === 2000, JSON.stringify(sug));
    const spentBefore = (await snapshot()).spent;
    const rec = await api("POST", `/assets/${moto.id}/purchase-payment`, { amount: 2000, kind: "down_payment" });
    check("records it", rec.status === 201, JSON.stringify(rec.data));
    const spentAfter = (await snapshot()).spent;
    check("it is this month's spending", Math.abs(spentAfter - spentBefore - 2000) < 0.01, `${spentBefore} → ${spentAfter}`);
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
