// Live browser check of Connect to Portol and Settings → Connected apps
// (deployed app or the isolated stack, smoke account; desktop mouse and phone touch):
//   npx tsx tests/live-mcp-oauth-ui-check.ts
//
// An outside app is played by this script: it registers itself, listens on a
// local address for the answer, and sends a real browser to /oauth/authorize.
//   - signed out, the person signs in and LANDS ON THE CONNECT SCREEN;
//   - the screen names the app and where access goes; the default is read only;
//   - Cancel returns access_denied and grants nothing;
//   - Allow (with a custom choice) returns a code; the tokens it buys carry
//     exactly the permissions picked on the screen;
//   - an invalid request shows an error and sends the person nowhere;
//   - Settings → Connected apps lists the app with its permissions, shows its
//     request history, saves a permission change, and revokes in two taps —
//     after which its token is refused;
//   - a task the app adds through MCP appears on the person's open Tasks page
//     without a reload (cross-device synchronization);
//   - the public /integrations page loads signed out and fits a phone.
import http from "node:http";
import { createHash, randomBytes } from "crypto";
import type { AddressInfo } from "net";
import { UI_BASE } from "./smoke/fixture/account";
import { LIVE_EMAIL, LIVE_PASSWORD } from "./helpers/live-account";
import { chromium, t, type Surface } from "./helpers/live-browser";
import { runWorkflowCheck } from "./helpers/live-workflow";
import { MCP_URL, callTool, form, mcp, send, toolText } from "./helpers/mcp-live";
import { requireLiveTestAccount } from "./helpers/test-account";

/** The "app": a local address that records what the browser is sent back with. */
async function listen() {
  let last: URL | null = null;
  let waiter: ((u: URL) => void) | null = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/callback") { last = url; waiter?.(url); waiter = null; }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body><p id='app-callback'>The app received the answer.</p></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    next: (ms = 30000) => new Promise<URL>((resolve, reject) => {
      if (last) { const u = last; last = null; return resolve(u); }
      const timer = setTimeout(() => { waiter = null; reject(new Error("the app was never sent an answer")); }, ms);
      waiter = (u) => { clearTimeout(timer); last = null; resolve(u); };
    }),
    close: () => new Promise((r) => server.close(r)),
  };
}

runWorkflowCheck("live-mcp-oauth-ui-check", async ({ tag, check, call, cleanup, section }) => {
  const app = await listen();
  cleanup(() => app.close());
  cleanup(async () => {
    const list = await call("GET", "/connected-apps");
    for (const c of (list.data?.connections ?? []).filter((x: any) => String(x.name).includes(tag))) await call("DELETE", `/connected-apps/${c.id}`);
    const tasks = await call("GET", "/tasks");
    for (const x of (Array.isArray(tasks.data) ? tasks.data : []).filter((y: any) => String(y.title).includes(tag))) await call("DELETE", `/tasks/${x.id}`);
  });
  const meta = (await send(`${UI_BASE}/.well-known/oauth-authorization-server`, { method: "GET" })).data;
  const appName = `Browser ${tag} app`;
  const reg = await send(meta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: appName, redirect_uris: [app.redirectUri] }) });
  const clientId = String(reg.data?.client_id || "");
  check(reg.status === 201 && !!clientId, `the app registers itself (${reg.status})`);
  const request = () => {
    const verifier = randomBytes(40).toString("base64url");
    const state = randomBytes(8).toString("hex");
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: app.redirectUri, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state, resource: MCP_URL });
    return { url: `${meta.authorization_endpoint}?${q.toString()}`, verifier, state };
  };
  const exchange = (code: string, verifier: string) =>
    send(meta.token_endpoint, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: app.redirectUri }));

  const browser = await chromium.launch();
  cleanup(() => browser.close());

  for (const surface of ["desktop", "phone"] as Surface[]) {
    const phone = surface === "phone";
    section(`${surface}: sign in, then the Connect screen`);
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: "America/Los_Angeles" }
      : { viewport: { width: 1280, height: 900 }, timezoneId: "America/Los_Angeles" });
    const page = await ctx.newPage();
    const problems: string[] = [];
    page.on("pageerror", (e: any) => problems.push(`script error: ${String(e).slice(0, 160)}`));
    page.on("response", (r: any) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && r.status() >= 500) problems.push(`${r.status()} ${u.pathname}`); });
    const press = async (selector: string) => { const el = page.locator(selector).locator("visible=true").first(); await el.waitFor({ timeout: 20000 }); await (phone ? el.tap() : el.click()); };
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

    // Signed out: the app sends the person to /oauth/authorize.
    const cancelReq = request();
    await page.goto(cancelReq.url);
    const email = page.locator(t("input-signin-email"));
    if (!(await email.isVisible({ timeout: 8000 }).catch(() => false))) {
      const start = page.getByRole("button", { name: /sign in|log in|get started/i }).first();
      await (phone ? start.tap({ timeout: 15000 }) : start.click({ timeout: 15000 })).catch(() => undefined);
      const tab = page.locator(t("tab-signin"));
      await (phone ? tab.tap({ timeout: 5000 }) : tab.click({ timeout: 5000 })).catch(() => undefined);
    }
    await email.waitFor({ timeout: 30000 });
    await email.fill(LIVE_EMAIL);
    await requireLiveTestAccount(); // a test account, or the run stops
    await page.fill(t("input-signin-password"), LIVE_PASSWORD);
    await press(t("button-signin"));
    await page.waitForSelector(t("oauth-client-name"), { timeout: 40000 });
    check((await page.textContent(t("oauth-client-name"))) === appName, "after signing in, the Connect screen is shown and names the app");
    check(/app on this device/.test((await page.textContent(t("oauth-returns-to"))) || ""), "it says where access will be handed");
    check((await page.getAttribute(t("oauth-preset-read"), "aria-checked")) === "true", "the default is read only");
    check((await overflow()) <= 0, "the screen fits the window");
    check((await call("GET", "/connected-apps")).data?.connections?.every((c: any) => c.name !== appName) === true, "opening the screen connected nothing");

    section(`${surface}: Cancel`);
    await press(t("oauth-cancel"));
    const denied = await app.next();
    await page.waitForSelector("#app-callback", { timeout: 20000 });
    check(denied.searchParams.get("error") === "access_denied" && denied.searchParams.get("state") === cancelReq.state && !denied.searchParams.get("code"), "Cancel sends the app access_denied with its state, and no code");

    section(`${surface}: Allow with a custom choice`);
    const allowReq = request();
    await page.goto(allowReq.url);
    await page.waitForSelector(t("oauth-client-name"), { timeout: 40000 });
    await page.selectOption(t("oauth-cat-tasks"), "write");
    await page.selectOption(t("oauth-cat-finance"), "none");
    await page.selectOption(t("oauth-cat-journal"), "none");
    check(/Tasks: read & add/i.test((await page.textContent(t("oauth-summary"))) || "") && !/Finance/.test((await page.textContent(t("oauth-summary"))) || ""), "the summary says exactly what is being granted");
    await press(t("oauth-allow"));
    const allowed = await app.next();
    await page.waitForSelector("#app-callback", { timeout: 20000 });
    const code = allowed.searchParams.get("code") || "";
    check(!!code && allowed.searchParams.get("state") === allowReq.state, "Allow sends the app a code with its state");
    const tok = await exchange(code, allowReq.verifier);
    check(tok.status === 200 && !!tok.data?.access_token, `the app exchanges the code for tokens (${tok.status})`);
    const access = String(tok.data?.access_token || "");
    const title = `Browser ${tag} ${surface} task`;
    const made = await callTool(access, "portol_create_task", { title });
    check(made.data?.result?.isError === false, "the app can add a task (granted)");
    const money = await callTool(access, "portol_query_expenses", {});
    check(money.data?.result?.isError === true && toolText(money).includes("CATEGORY_NOT_ALLOWED"), "it cannot read finance (not granted)");
    const journal = await callTool(access, "portol_read_journal", {});
    check(journal.data?.result?.isError === true, "it cannot read the journal (not granted)");
    const del = await callTool(access, "portol_delete_task", { title });
    check(del.data?.result?.isError === true && toolText(del).includes("ACTION_NOT_ALLOWED"), "it cannot delete (not granted)");

    section(`${surface}: what the app writes shows on an open screen, without a reload`);
    await page.goto(`${UI_BASE}/#/dashboard/tasks`);
    await page.waitForSelector(t("page-tasks"), { timeout: 40000 });
    // Nothing like the task made above: a very similar task is answered with the existing one.
    const liveTitle = `Water the ferns ${tag} ${surface}`;
    check(!((await page.textContent(t("page-tasks"))) || "").includes(liveTitle), "the Tasks page is open and does not show the task yet");
    const liveMade = await callTool(access, "portol_create_task", { title: liveTitle });
    check(liveMade.data?.result?.isError === false, "the app adds a task through MCP while the page is open");
    const appeared = await page.waitForFunction(([sel, text]: string[]) => (document.querySelector(sel)?.textContent || "").includes(text), [t("page-tasks"), liveTitle], { timeout: 75000 }).then(() => true).catch(() => false);
    check(appeared, "the open Tasks page shows it without a reload (the page asks for the account's data version twice a minute)");

    section(`${surface}: an invalid request`);
    await page.goto(`${meta.authorization_endpoint}?client_id=pc_bogus&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&response_type=code&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`);
    await page.waitForSelector(t("oauth-error"), { timeout: 30000 });
    check(new URL(page.url()).pathname === "/oauth/authorize" && (await page.locator(t("oauth-allow")).count()) === 0, "an unregistered app gets an error, no Allow button, and the person is sent nowhere");

    section(`${surface}: Settings → Connected apps`);
    await page.goto(`${UI_BASE}/#/settings`);
    await page.waitForSelector(t("connected-apps-list"), { timeout: 40000 });
    const list = await call("GET", "/connected-apps");
    const conn = (list.data?.connections ?? []).filter((c: any) => c.name === appName).sort((x: any, y: any) => String(y.createdAt).localeCompare(String(x.createdAt)))[0];
    check(!!conn, "the app is listed in the account's connections");
    const row = page.locator(t(`connected-app-${conn.id}`));
    await row.scrollIntoViewIfNeeded();
    const rowText = (await row.textContent()) || "";
    check(rowText.includes(appName) && /Tasks: read & add/i.test(rowText) && /connected/i.test(rowText) && /last activity/i.test(rowText), "its row shows the name, permissions, connection date and last activity");
    await press(t(`connected-app-history-${conn.id}`));
    await page.waitForSelector(t(`mcp-activity-${conn.id}`), { timeout: 30000 });
    const history = (await page.textContent(t(`mcp-activity-${conn.id}`))) || "";
    check(history.includes(title) && /Refused/i.test(history) && /was connected/i.test(history), "its request history shows the task it made, what was refused, and when it connected");
    await press(t(`connected-app-permissions-${conn.id}`));
    await page.selectOption(t(`edit-${conn.id}-cat-tasks`), "full");
    await press(t(`connected-app-save-${conn.id}`));
    await page.waitForFunction((sel: string) => /Tasks: full/i.test(document.querySelector(sel)?.textContent || ""), t(`connected-app-grant-${conn.id}`), { timeout: 30000 });
    let del2 = await callTool(access, "portol_delete_task", { title });
    for (let i = 0; i < 6 && del2.data?.result?.isError !== false; i++) { await page.waitForTimeout(3000); del2 = await callTool(access, "portol_delete_task", { title }); }
    check(del2.data?.result?.isError === false, "after the change is saved, the app can delete the task");
    check((await overflow()) <= 0, "Settings still fits the window with the card open");

    await press(t(`connected-app-revoke-${conn.id}`));
    check(/Tap again/i.test((await page.textContent(t(`connected-app-revoke-${conn.id}`))) || ""), "Revoke asks for a second tap");
    check((await call("GET", "/connected-apps")).data?.connections?.some((c: any) => c.id === conn.id) === true, "…and the first tap revoked nothing");
    await press(t(`connected-app-revoke-${conn.id}`));
    await page.waitForFunction((sel: string) => !document.querySelector(sel), t(`connected-app-${conn.id}`), { timeout: 30000 });
    let gone = await mcp(access, "tools/list");
    for (let i = 0; i < 6 && gone.status !== 401; i++) { await page.waitForTimeout(3000); gone = await mcp(access, "tools/list"); }
    check(gone.status === 401, `after the second tap the row is gone and the app's token is refused (${gone.status})`);
    const refresh = await send(meta.token_endpoint, form({ grant_type: "refresh_token", refresh_token: String(tok.data?.refresh_token || ""), client_id: clientId }));
    check(refresh.status === 400, `…and its refresh token buys nothing (${refresh.status})`);
    check(problems.length === 0, `no script error or 5xx on the way${problems.length ? `: ${problems.join("; ")}` : ""}`);
    await ctx.close();

    section(`${surface}: the public integrations page, signed out`);
    const anon = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 900 } });
    const pub = await anon.newPage();
    await pub.goto(`${UI_BASE}/integrations`);
    await pub.waitForSelector(t("integrations-page"), { timeout: 40000 });
    const body = (await pub.textContent(t("integrations-page"))) || "";
    check(/Connect to Portol/.test(body) && (await pub.locator(`${t("integrations-categories")} tbody tr`).count()) === 8, "it explains connecting and lists every permission category, without signing in");
    check((await pub.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0, "it fits the window");
    await anon.close();
  }
});
