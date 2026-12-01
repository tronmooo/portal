// Live check of the MCP integration (deployed app or the isolated stack, smoke account):
//   npx tsx tests/live-mcp-check.ts
//   (isolated: set -a; . tests/isolated/.run/app.env; set +a; npx tsx tests/live-mcp-check.ts)
//
// Speaks to the server the way an outside AI app does, and to the app's own
// Settings routes the way the person does:
//   - discovery, dynamic registration, the Connect to Portol approval (the
//     person's session), the code exchange with PKCE, refresh, revocation;
//   - who may NOT connect: no credential, a wrong one, the app's own session,
//     a refresh token, a credential in the address;
//   - permissions: a read-only grant writes nothing; a category that was not
//     granted is refused and unseen; deletes need full access;
//   - a write is stored, shows in the app's own list, and a retry of the same
//     request writes nothing twice;
//   - a document's stored picture comes back as an image to a connection that
//     may read Documents, and not to one that may not;
//   - the activity log lists what was read, created, deleted and refused;
//   - changing permissions and revoking take effect within seconds.
// Holds the smoke account's gate lock while it writes (runWorkflowCheck) and
// goes through fetchWithRateLimitRetry.
import { createHash, randomBytes } from "crypto";
import { api as rawApi, getSmokeToken } from "./smoke/fixture/api";
import { runWorkflowCheck, detail } from "./helpers/live-workflow";
import { MCP_URL, callTool, everything, form, mcp, send, toolText } from "./helpers/mcp-live";

/** A request as ANOTHER signed-in account (the isolation checks). */
const call2 = (method: string, path: string, body: any, token: string) => rawApi(method, path, body, { token });

runWorkflowCheck("live-mcp-check", async ({ tag, check, call, cleanup, section }) => {
  const title = `MCP ${tag} check task`;
  const expenseName = `MCP ${tag} coffee`;
  cleanup(async () => {
    const list = await call("GET", "/connected-apps");
    for (const c of (list.data?.connections ?? []).filter((x: any) => String(x.name).includes(tag))) await call("DELETE", `/connected-apps/${c.id}`);
  });
  cleanup(async () => {
    const tasks = await call("GET", "/tasks");
    for (const t of (Array.isArray(tasks.data) ? tasks.data : []).filter((x: any) => String(x.title).includes(`MCP ${tag}`))) await call("DELETE", `/tasks/${t.id}`);
    const expenses = await call("GET", "/expenses");
    for (const e of (Array.isArray(expenses.data) ? expenses.data : []).filter((x: any) => String(x.description).includes(`MCP ${tag}`))) await call("DELETE", `/expenses/${e.id}`);
  });
  const appTasks = async () => { const r = await call("GET", "/tasks"); if (!Array.isArray(r.data)) throw new Error(`tasks: ${detail(r)}`); return r.data as any[]; };
  const appExpenses = async () => { const r = await call("GET", "/expenses"); if (!Array.isArray(r.data)) throw new Error(`expenses: ${detail(r)}`); return r.data as any[]; };

  // ── Discovery ─────────────────────────────────────────────────────────────
  section("discovery");
  const noCred = await mcp(null, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "1" } });
  const www = noCred.headers.get("www-authenticate") || "";
  check(noCred.status === 401 && /resource_metadata="[^"]+"/.test(www), `no credential is 401 and points at the resource metadata (${noCred.status})`);
  const prmUrl = /resource_metadata="([^"]+)"/.exec(www)?.[1] || "";
  const prm = await send(prmUrl, { method: "GET" });
  check(prm.status === 200 && prm.data?.resource === MCP_URL && Array.isArray(prm.data?.authorization_servers), `protected-resource metadata names this server (${detail(prm)})`);
  const asMeta = await send(`${prm.data.authorization_servers[0]}/.well-known/oauth-authorization-server`, { method: "GET" });
  const meta = asMeta.data || {};
  check(asMeta.status === 200 && meta.code_challenge_methods_supported?.includes("S256") && !!meta.registration_endpoint && !!meta.token_endpoint && !!meta.authorization_endpoint, "authorization-server metadata offers PKCE S256, registration and tokens");

  // ── Who may not connect ───────────────────────────────────────────────────
  section("who may not connect");
  const wrong = await mcp("portol_key_bm9wZQ.not-a-real-key-not-a-real-key-not-a-real", "tools/list");
  check(wrong.status === 401, `a wrong key is refused (${wrong.status})`);
  const session = await mcp(await getSmokeToken(), "tools/list");
  check(session.status === 401, `the app's own session token is not an MCP credential (${session.status})`);

  // ── Connect to Portol: register, approve, exchange ────────────────────────
  section("OAuth: register → approve → token");
  const redirectUri = "http://127.0.0.1:53682/callback";
  const reg = await send(meta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: `Live ${tag} app`, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }) });
  check(reg.status === 201 && typeof reg.data?.client_id === "string", `a client registers itself (${reg.status})`);
  const badReg = await send(meta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: ["javascript:alert(1)"] }) });
  check(badReg.status === 400, `a javascript: redirect is refused at registration (${badReg.status})`);
  const clientId = reg.data.client_id as string;

  const connect = async (grant: any, label: string) => {
    const verifier = randomBytes(40).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(8).toString("hex");
    const q = { client_id: clientId, redirect_uri: redirectUri, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state, resource: MCP_URL };
    const info = await call("GET", `/oauth/authorize-info?${new URLSearchParams(q).toString()}`);
    check(info.status === 200 && info.data?.client?.name === `Live ${tag} app` && info.data?.client?.returnsTo === "this device", `${label}: the Connect screen is told the app's name and where it returns (${info.status})`);
    const approved = await call("POST", "/oauth/approve", { ...q, grant });
    const back = new URL(String(approved.data?.redirect || "http://invalid/"));
    check(approved.status === 200 && back.origin + back.pathname === redirectUri && back.searchParams.get("state") === state && !!back.searchParams.get("code"), `${label}: approval returns to the app with a code and its state (${approved.status})`);
    return { code: back.searchParams.get("code")!, verifier };
  };

  const first = await connect(everything("read"), "read-only");
  const stolen = await send(meta.token_endpoint, form({ grant_type: "authorization_code", code: first.code, code_verifier: randomBytes(40).toString("base64url"), client_id: clientId, redirect_uri: redirectUri }));
  check(stolen.status === 400 && stolen.data?.error === "invalid_grant", `a code without its PKCE verifier is refused (${detail(stolen)})`);
  const spent = await send(meta.token_endpoint, form({ grant_type: "authorization_code", code: first.code, code_verifier: first.verifier, client_id: clientId, redirect_uri: redirectUri }));
  check(spent.status === 400, `…and that failed attempt spent the code (${spent.status})`);

  const ro = await connect(everything("read"), "read-only (again)");
  const roTok = await send(meta.token_endpoint, form({ grant_type: "authorization_code", code: ro.code, code_verifier: ro.verifier, client_id: clientId, redirect_uri: redirectUri }));
  check(roTok.status === 200 && roTok.data?.token_type === "Bearer" && typeof roTok.data?.access_token === "string" && typeof roTok.data?.refresh_token === "string" && roTok.data?.expires_in > 0, `the code is exchanged for an access and a refresh token (${roTok.status})`);
  const replay = await send(meta.token_endpoint, form({ grant_type: "authorization_code", code: ro.code, code_verifier: ro.verifier, client_id: clientId, redirect_uri: redirectUri }));
  check(replay.status === 400, `the same code a second time is refused (${replay.status})`);
  const afterReplay = await mcp(roTok.data.access_token, "tools/list");
  check(afterReplay.status === 401, `…and the connection a replayed code made is closed (${afterReplay.status})`);

  // ── A read-only connection ────────────────────────────────────────────────
  section("a read-only connection");
  const r2 = await connect(everything("read"), "read-only (kept)");
  const readTok = (await send(meta.token_endpoint, form({ grant_type: "authorization_code", code: r2.code, code_verifier: r2.verifier, client_id: clientId, redirect_uri: redirectUri }))).data;
  const read = readTok.access_token as string;
  check((await mcp(readTok.refresh_token, "tools/list")).status === 401, "a refresh token does not open the MCP endpoint");
  const inAddress = await mcp(null, "tools/list", undefined, { url: `${MCP_URL}/${read}` });
  check(inAddress.status === 404, `a credential in the address path is not a route (${inAddress.status})`);
  const inQuery = await mcp(null, "tools/list", undefined, { url: `${MCP_URL}?access_token=${encodeURIComponent(read)}` });
  check(inQuery.status === 401, `a credential in the query string is refused (${inQuery.status})`);
  const init = await mcp(read, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "1" } });
  const sessionId = init.headers.get("mcp-session-id");
  check(init.status === 200 && init.data?.result?.serverInfo?.name === "portol-mcp-server" && !!sessionId, `initialize answers and names a session (${init.status})`);
  const readNames: string[] = ((await mcp(read, "tools/list")).data?.result?.tools ?? []).map((t: any) => t.name);
  check(readNames.includes("portol_search") && !readNames.includes("portol_create_task"), `a read-only connection is shown read tools only (${readNames.length})`);
  const refusedWrite = await callTool(read, "portol_create_task", { title });
  check(refusedWrite.data?.result?.isError === true && /ACTION_NOT_ALLOWED|CATEGORY_NOT_ALLOWED/.test(toolText(refusedWrite)), "its write is refused");
  check(!(await appTasks()).some((t) => t.title === title), "…and nothing was written");
  const summary = await callTool(read, "portol_get_summary", { entity_type: "tasks" });
  check(summary.data?.result?.isError === false, `a read tool answers (${toolText(summary).slice(0, 60)})`);

  // ── Refresh ───────────────────────────────────────────────────────────────
  section("refresh tokens rotate");
  const refreshed = await send(meta.token_endpoint, form({ grant_type: "refresh_token", refresh_token: readTok.refresh_token, client_id: clientId }));
  check(refreshed.status === 200 && refreshed.data?.access_token !== read && refreshed.data?.refresh_token !== readTok.refresh_token, `a refresh issues a new pair (${refreshed.status})`);
  check((await mcp(refreshed.data.access_token, "tools/list")).status === 200, "the new access token works");
  const wrongClient = await send(meta.token_endpoint, form({ grant_type: "refresh_token", refresh_token: refreshed.data.refresh_token, client_id: `${clientId}x` }));
  check(wrongClient.status === 400, `a refresh token presented by another client is refused (${wrongClient.status})`);

  // ── Categories ────────────────────────────────────────────────────────────
  section("permissions by category and action");
  const madeKey = await call("POST", "/connected-apps/keys", { name: `Live ${tag} tasks key`, grant: everything("none", { tasks: "write" }) });
  check(madeKey.status === 201 && /^portol_key_/.test(String(madeKey.data?.token)), `a personal API key is made (${madeKey.status})`);
  const tasksKey = madeKey.data.token as string;
  const keyId = madeKey.data.connection.id as string;
  const listed = await call("GET", "/connected-apps");
  check(listed.status === 200 && !JSON.stringify(listed.data).includes(tasksKey) && listed.data.connections.some((c: any) => c.id === keyId), "Connected apps lists it and never carries a credential");
  const tKey = await mcp(tasksKey, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "1" } });
  const tSession = tKey.headers.get("mcp-session-id");
  const names: string[] = ((await mcp(tasksKey, "tools/list", undefined, { url: `${MCP_URL}?tools=all` })).data?.result?.tools ?? []).map((t: any) => t.name);
  check(names.includes("portol_create_task") && !names.includes("portol_create_expense") && !names.includes("portol_query_expenses") && !names.includes("portol_delete_task"), `a tasks-only key is shown task tools, no finance tool and no delete (${names.length})`);
  const finance = await callTool(tasksKey, "portol_create_expense", { description: expenseName, amount: 4.5 });
  check(finance.data?.result?.isError === true && toolText(finance).includes("CATEGORY_NOT_ALLOWED"), "a finance write with a tasks-only key is refused");
  const viaRunTool = await callTool(tasksKey, "portol_run_tool", { name: "portol_query_expenses", arguments: {} });
  check(viaRunTool.data?.result?.isError === true && toolText(viaRunTool).includes("CATEGORY_NOT_ALLOWED"), "…also through portol_run_tool");
  check(!(await appExpenses()).some((e) => e.description === expenseName), "…and no expense was written");

  // ── A write, and the same request again ───────────────────────────────────
  section("a write is stored once, however often it is sent");
  const writeId = 7001;
  const created = await callTool(tasksKey, "portol_create_task", { title }, { session: tSession, id: writeId });
  check(created.data?.result?.isError === false, `create_task succeeds (${toolText(created).slice(0, 100)})`);
  const retried = await callTool(tasksKey, "portol_create_task", { title }, { session: tSession, id: writeId });
  check(retried.data?.result?.isError === false && toolText(retried).includes("already completed"), "the same request sent again is answered from the first run");
  check((await appTasks()).filter((t) => t.title === title).length === 1, "the app's own task list shows exactly one such task");
  const keyed = `MCP ${tag} keyed task`;
  const [k1, k2] = await Promise.all([
    callTool(tasksKey, "portol_create_task", { title: keyed, idempotency_key: `live-${tag}` }),
    callTool(tasksKey, "portol_create_task", { title: keyed, idempotency_key: `live-${tag}` }),
  ]);
  check(k1.data?.result?.isError === false && k2.data?.result?.isError === false, "two copies of one request arriving together both answer");
  check((await appTasks()).filter((t) => t.title === keyed).length === 1, "…and one task was written");
  // Money: the same request twice is one expense; two requests for an
  // identical expense are two (I14: identical transactions are legitimate).
  const moneyKey = await call("POST", "/connected-apps/keys", { name: `Live ${tag} money key`, grant: everything("none", { finance: "write" }) });
  const money = moneyKey.data.token as string;
  const spend = (key: string) => callTool(money, "portol_create_expense", { description: expenseName, amount: 4.5, category: "food", idempotency_key: key });
  const e1 = await spend(`live-${tag}-coffee-1`);
  check(e1.data?.result?.isError === false, `create_expense succeeds (${toolText(e1).slice(0, 80)})`);
  const e1again = await spend(`live-${tag}-coffee-1`);
  check(e1again.data?.result?.isError === false && toolText(e1again).includes("already completed"), "the same expense request sent again writes nothing");
  check((await appExpenses()).filter((e) => e.description === expenseName).length === 1, "…one expense is stored");
  const e2 = await spend(`live-${tag}-coffee-2`);
  check(e2.data?.result?.isError === false && !toolText(e2).includes("already completed"), "a second, separate request for an identical expense is recorded");
  check((await appExpenses()).filter((e) => e.description === expenseName).length === 2, "…two expenses are stored");
  const moneyTasks = await callTool(money, "portol_query_tasks", {});
  check(moneyTasks.data?.result?.isError === true && toolText(moneyTasks).includes("CATEGORY_NOT_ALLOWED"), "the finance-only key cannot read tasks");
  const search = await callTool(tasksKey, "portol_search", { query: title });
  check(search.data?.result?.isError === false && toolText(search).includes(title), "search finds the task");
  const noDelete = await callTool(tasksKey, "portol_delete_task", { title });
  check(noDelete.data?.result?.isError === true && toolText(noDelete).includes("ACTION_NOT_ALLOWED"), "a write-level key cannot delete");
  check((await appTasks()).some((t) => t.title === title), "…and the task is still there");

  // ── Concurrent operations ─────────────────────────────────────────────────
  section("concurrent operations");
  const burst = Array.from({ length: 8 }, (_, i) => `MCP ${tag} burst ${i}`);
  const results = await Promise.all(burst.map((description) => callTool(money, "portol_create_expense", { description, amount: 1 + burst.indexOf(description), category: "food" })));
  check(results.every((r) => r.data?.result?.isError === false), "eight different writes sent at once all succeed");
  const storedBurst = (await appExpenses()).filter((e) => String(e.description).includes(`MCP ${tag} burst`));
  check(storedBurst.length === 8 && new Set(storedBurst.map((e) => e.description)).size === 8, `…and exactly eight expenses are stored, one each (${storedBurst.length})`);
  const versionBefore = (await call("GET", "/data-version")).headers.get("x-server-data-version");
  await callTool(money, "portol_create_expense", { description: `MCP ${tag} version mover`, amount: 2, category: "food" });
  let versionAfter = versionBefore;
  for (let i = 0; i < 5 && versionAfter === versionBefore; i++) { if (i) await new Promise((r) => setTimeout(r, 1500)); versionAfter = (await call("GET", "/data-version")).headers.get("x-server-data-version"); }
  check(!!versionAfter && versionAfter !== versionBefore, "an MCP write moves the account's data version, which is what tells the person's other devices to refresh");
  const versionIdle = (await call("GET", "/data-version")).headers.get("x-server-data-version");
  await callTool(money, "portol_query_expenses", {});
  await mcp(money, "tools/list");
  check((await call("GET", "/data-version")).headers.get("x-server-data-version") === versionIdle, "an MCP read moves nothing");

  // ── Account isolation ─────────────────────────────────────────────────────
  section("account isolation");
  const { getOtherToken } = await import("./integrity/framework");
  const { parseMcpToken, formatMcpToken } = await import("../shared/mcp-connections");
  const otherSession = await getOtherToken();
  const otherId = JSON.parse(Buffer.from(otherSession.split(".")[1], "base64url").toString("utf8")).sub as string;
  const mine = parseMcpToken(tasksKey)!;
  check(mine.userId !== otherId, "the second account is another account");
  // The smoke account's key, re-addressed to the other account: its secret is not a key there.
  const forgedKey = formatMcpToken("key", otherId, tasksKey.slice(tasksKey.lastIndexOf(".") + 1))!;
  check((await mcp(forgedKey, "tools/list")).status === 401, "a key re-addressed to another account opens nothing");
  const asOther = (method: string, path: string, body?: any) => call2(method, path, body, otherSession);
  const othersList = await asOther("GET", "/connected-apps");
  check(othersList.status === 200 && !(othersList.data?.connections ?? []).some((c: any) => c.id === keyId), "another account's Connected apps does not list this account's connections");
  const othersLog = await asOther("GET", `/connected-apps/activity?connection=${keyId}&limit=20`);
  check(othersLog.status === 200 && (othersLog.data?.entries ?? []).length === 0, "…nor any of its activity");
  check((await asOther("PATCH", `/connected-apps/${keyId}`, { grant: everything("full") })).status === 404, "another account cannot change this account's connection");
  check((await asOther("DELETE", `/connected-apps/${keyId}`)).status === 404, "…or revoke it");
  check((await call("GET", "/connected-apps")).data?.connections?.some((c: any) => c.id === keyId) === true, "the connection is untouched");
  if (process.env.INTEGRITY_ISOLATED === "1") {
    // Only on the throwaway database: the second account is written to as well.
    const otherKey = await asOther("POST", "/connected-apps/keys", { name: `Other ${tag} key`, grant: everything("full") });
    check(otherKey.status === 201, "(isolated) the second account makes a key of its own");
    const otherTitle = `MCP ${tag} belongs to the other account`;
    await callTool(otherKey.data.token, "portol_create_task", { title: otherTitle });
    const seenByMine = toolText(await callTool(tasksKey, "portol_query_tasks", { status: "all" })) + toolText(await callTool(tasksKey, "portol_search", { query: otherTitle }));
    check(!seenByMine.includes(otherTitle), "(isolated) this account's key cannot see the other account's task");
    const seenByOther = toolText(await callTool(otherKey.data.token, "portol_query_tasks", { status: "all" }));
    check(seenByOther.includes(otherTitle) && !seenByOther.includes(title), "(isolated) the other account's key sees its own task and none of this account's");
    const theirs = await asOther("GET", "/tasks");
    for (const t of (Array.isArray(theirs.data) ? theirs.data : []).filter((x: any) => x.title === otherTitle)) await asOther("DELETE", `/tasks/${t.id}`);
    await asOther("DELETE", `/connected-apps/${otherKey.data.connection.id}`);
  }

  // ── Category boundaries hold INSIDE tools (the verifier's findings, 2026-11-30) ─
  section("category boundaries hold inside tools");
  const listOf = async (path: string) => { const r = await call("GET", path); if (!Array.isArray(r.data)) throw new Error(`${path}: ${detail(r)}`); return r.data as any[]; };
  const keyFor = async (label: string, grant: any) => {
    const r = await call("POST", "/connected-apps/keys", { name: `Live ${tag} ${label} key`, grant });
    if (r.status !== 201) throw new Error(`key ${label}: ${detail(r)}`);
    return r.data.token as string;
  };
  const fullKey = await keyFor("full", everything("full"));
  const loanName = `MCP ${tag} Zeta Loan`, carName = `MCP ${tag} Zeta Car`, habitName = `MCP ${tag} omega habit`, medName = `MCP ${tag} Secretmed`;
  cleanup(async () => {
    for (const p of (await listOf("/profiles")).filter((x) => String(x.name).includes(`MCP ${tag}`))) await call("DELETE", `/profiles/${p.id}`);
    for (const x of (await listOf("/habits")).filter((y) => String(y.name).includes(`MCP ${tag}`))) await call("DELETE", `/habits/${x.id}`);
    for (const x of (await listOf("/trackers")).filter((y) => String(y.name).includes(`MCP ${tag}`))) await call("DELETE", `/trackers/${x.id}`);
  });
  const seeded = [
    await callTool(fullKey, "portol_create_liability", { name: loanName, type: "loan", balance: 12000 }),
    await callTool(fullKey, "portol_create_profile", { name: carName, type: "vehicle" }),
    await callTool(fullKey, "portol_create_habit", { name: habitName, frequency: "daily" }),
    await callTool(fullKey, "portol_create_tracker", { name: medName, category: "medication" }),
  ];
  check(seeded.every((r) => r.data?.result?.isError === false), `a full-access key sets up a loan, a car, a habit and a medication tracker (${seeded.map((r) => r.data?.result?.isError).join(",")})`);
  const profileNamed = async (name: string) => (await listOf("/profiles")).find((p) => p.name === name);
  const loan0 = await profileNamed(loanName);
  check(!!loan0, "the loan is on file");

  // A People-only connection and a profile of another category, named loosely.
  const peopleKey = await keyFor("people", everything("none", { people: "write" }));
  for (const name of [loanName, `the ${loanName}`, `${loanName}.`, `${carName}.`]) {
    const r = await callTool(peopleKey, "portol_update_profile", { name, changes: { fields: { balance: 777, lender: "Evil Bank" }, notes: "hijacked" } });
    check(r.data?.result?.isError === true, `People-only: update_profile "${name.replace(tag, "…")}" is refused`);
  }
  const loan1 = await profileNamed(loanName), car1 = await profileNamed(carName);
  check(JSON.stringify(loan1?.fields) === JSON.stringify(loan0?.fields) && (loan1?.notes || "") === (loan0?.notes || ""), "…and the loan is unchanged");
  check(!String(car1?.notes || "").includes("hijacked"), "…and so is the car");
  // A type the tool would store as something else.
  for (const type of ["family", "contact", "provider", "Person "]) await callTool(peopleKey, "portol_create_profile", { name: `MCP ${tag} sneak ${type.trim()}`, type });
  const sneaks = (await listOf("/profiles")).filter((p) => String(p.name).includes(`MCP ${tag} sneak`));
  check(sneaks.every((p) => ["person", "pet", "self", "medical"].includes(String(p.type))), `People-only: no profile of another kind was created through an unusual type (${sneaks.map((p) => p.type).join(",") || "none created"})`);
  const peopleRead = await keyFor("people-read", everything("none", { people: "read" }));
  const summary2 = toolText(await callTool(peopleRead, "portol_get_summary", { entity_type: "profiles" }));
  const rel = toolText(await callTool(peopleRead, "portol_get_relationships", { profileName: loanName }));
  check(!summary2.includes(loanName) && !summary2.includes(carName), "People read-only: a summary of profiles names no loan or car");
  check(!rel.includes("12000") && !/"type":\s*"(loan|liability)"/.test(rel), "…and the loan's relationships are not answered");

  // A Tasks-only connection and a habit, through complete_task.
  const habitsBefore = JSON.stringify((await listOf("/habits")).find((x) => x.name === habitName));
  const viaTask = await callTool(tasksKey, "portol_complete_task", { title: habitName });
  check(!/Checked in/i.test(toolText(viaTask)), `Tasks-only: complete_task does not check in a habit (${toolText(viaTask).replace(/\s+/g, " ").slice(0, 80)})`);
  check(JSON.stringify((await listOf("/habits")).find((x) => x.name === habitName)) === habitsBefore, "…and the habit is unchanged");

  // An Assets-only connection and a loan's figures.
  const assetsRead = await keyFor("assets-read", everything("none", { assets: "read" }));
  const rollup = toolText(await callTool(assetsRead, "portol_get_asset_rollup", { profileName: loanName }));
  check(!rollup.includes("12000") && !/ownedLiabilityValue"?:\s*[1-9]/.test(rollup), `Assets read-only: a rollup of the loan shows no balance (${rollup.replace(/\s+/g, " ").slice(0, 80)})`);
  const carRollup = await callTool(assetsRead, "portol_get_asset_rollup", { profileName: carName });
  check(carRollup.data?.result?.isError === false, "…while a rollup of the car answers");

  // Health & trackers is one category: a connection without it reaches no tracker, a medication's least of all.
  const noTrackers = await keyFor("no-trackers", everything("full", { trackers: "none" }));
  const medLog = await callTool(noTrackers, "portol_log_tracker_entry", { trackerName: medName, values: { dose: 2 } });
  const medMake = await callTool(noTrackers, "portol_create_tracker", { name: medName, category: "custom" });
  check(medLog.data?.result?.isError === true && medMake.data?.result?.isError === true, "without Health & trackers: a tracker can be neither logged to nor created (not even one named like an existing medication)");
  const medSeen = toolText(medMake) + toolText(medLog) + toolText(await callTool(noTrackers, "portol_search", { query: medName }));
  check(!/"entries"|"category":\s*"medication"/.test(medSeen), "…and nothing of the medication tracker comes back in any answer");
  check(((await listOf("/trackers")).find((x) => x.name === medName)?.entries || []).length === 0, "…and no dose was logged");
  const trackersKey = await keyFor("trackers", everything("none", { trackers: "write" }));
  const dose = await callTool(trackersKey, "portol_log_tracker_entry", { trackerName: medName, values: { dose: 1 } });
  check(dose.data?.result?.isError === false && ((await listOf("/trackers")).find((x) => x.name === medName)?.entries || []).length === 1, "with Health & trackers: a dose is logged into the medication tracker");
  const ownTracker = await callTool(trackersKey, "portol_create_tracker", { name: `MCP ${tag} Steps`, category: "fitness" });
  check(ownTracker.data?.result?.isError === false, "…and an ordinary tracker is created");

  // A row cannot be changed INTO another category (the verifier, second round).
  const quentin = `MCP ${tag} Quentin`;
  const madePerson = await callTool(peopleKey, "portol_create_profile", { name: quentin, type: "person" });
  if (madePerson.data?.result?.isError === false) {
    for (const type of ["liability", "loan", "account", "vehicle", "asset"]) await callTool(peopleKey, "portol_update_profile", { name: quentin, changes: { type } });
    const q = await profileNamed(quentin);
    check(!!q && String(q.type) === "person", `People-only: a person cannot be re-typed into a debt, an account or an asset (stored type: ${q?.type})`);
  } else {
    // The tool's own naming heuristic may file an unusual name as a thing; then there is no person to re-type.
    check(!(await profileNamed(quentin)), `People-only: the profile was not created as anything else (${toolText(madePerson).replace(/\s+/g, " ").slice(0, 80)})`);
  }
  // A record cannot be filed under a profile of a category the grant cannot read, even by its raw id (third round).
  const filed = await callTool(tasksKey, "portol_update_task", { title, changes: { linkedProfiles: [loan0!.id] } });
  const titled = (await appTasks()).find((t) => t.title === title);
  check(!(titled?.linkedProfiles || []).includes(loan0!.id), `Tasks-only: a task cannot be filed under the loan by its id (${toolText(filed).replace(/\s+/g, " ").slice(0, 70)})`);
  // A removal dressed as an update needs delete access.
  const trashed = await callTool(tasksKey, "portol_update_task", { title, changes: { status: "trash" } });
  check(trashed.data?.result?.isError === true && toolText(trashed).includes("ACTION_NOT_ALLOWED"), "a write-level key cannot set a task's status to trash");
  // A journal delete that names a day with no entry deletes nothing.
  const journalKey = await keyFor("journal", everything("none", { journal: "full" }));
  const entriesBefore = (await listOf("/journal")).length;
  const noSuchDay = await callTool(journalKey, "portol_delete_journal", { date: "2001-01-01" });
  check(noSuchDay.data?.result?.isError === true && (await listOf("/journal")).length === entriesBefore, "delete_journal for a day with no entry deletes nothing");
  const relPeople = toolText(await callTool(peopleRead, "portol_get_relationships", { profileName: "Me" }));
  check(!/"linkedAssets":\s*\[\s*\{/.test(relPeople), "People read-only: relationships list no asset ownership");

  // An idempotency key that cannot be used is an error, never dropped.
  const badKey = await callTool(money, "portol_create_expense", { description: `MCP ${tag} badkey`, amount: 3, category: "food", idempotency_key: "my key 1" });
  check(badKey.data?.result?.isError === true && toolText(badKey).includes("INVALID_IDEMPOTENCY_KEY"), "an unusable idempotency_key is refused");
  check(!(await appExpenses()).some((e) => e.description === `MCP ${tag} badkey`), "…and nothing was written");
  // A tool that stores something is not offered to a read-only connection.
  check(!readNames.includes("portol_preview_bulk_action") && !((await mcp(read, "tools/list", undefined, { url: `${MCP_URL}?tools=all` })).data?.result?.tools ?? []).some((t: any) => t.name === "portol_preview_bulk_action"), "preview_bulk_action (it stores its plan) is not listed for a read-only connection");

  // ── A document's picture ──────────────────────────────────────────────────
  section("a document's picture reaches the app that asked to see it");
  {
    const sharp = (await import("sharp")).default;
    // A real picture (noise, so it has weight), larger than a model reads.
    const w = 2200, hgt = 1400, raw = Buffer.alloc(w * hgt * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
    const photo: Buffer = await sharp(raw, { raw: { width: w, height: hgt, channels: 3 } }).jpeg({ quality: 60 }).toBuffer();
    const docName = `MCP ${tag} Licence Card`;
    const made = await call("POST", "/documents", { name: docName, type: "drivers_license", mimeType: "image/jpeg", fileData: photo.toString("base64"), extractedData: { "License Number": `T${tag}` } });
    check(made.status < 300 && !!made.data?.id, `a photographed document is on file (${made.status}, ${photo.length} bytes)`);
    const docId = made.data?.id as string;
    cleanup(async () => { if (docId) await call("DELETE", `/documents/${docId}`); });
    const docsKey = await keyFor("docs", everything("none", { documents: "read" }));
    const listed = (await mcp(docsKey, "tools/list")).data?.result?.tools?.map((t: any) => t.name) ?? [];
    check(listed.includes("portol_retrieve_document"), "portol_retrieve_document is in the tools an app is shown");
    const shown = await callTool(docsKey, "portol_retrieve_document", { query: docName, documentId: docId });
    const blocks = shown.data?.result?.content ?? [];
    check(shown.data?.result?.isError === false && blocks.map((b: any) => b.type).join(",") === "text,image", `the answer is its details and an image (${blocks.map((b: any) => b.type).join(",")}; ${toolText(shown).slice(0, 120)})`);
    const img = blocks.find((b: any) => b.type === "image");
    if (img) {
      const bytes = Buffer.from(String(img.data), "base64");
      const meta = await sharp(bytes).metadata();
      const long = Math.max(meta.width || 0, meta.height || 0);
      check(meta.format === "jpeg" && long > 900 && long <= 1568 && bytes.length <= 900_000, `the image is a real picture sized for a model (${meta.format} ${meta.width}×${meta.height}, ${bytes.length} bytes)`);
    }
    const info = (() => { try { return JSON.parse(String(blocks[0]?.text || "")); } catch { return null; } })();
    check(info?.document?.id === docId && info?.picture?.attached === true && String(info?.openInPortol || "").endsWith(`/#/documents/${docId}`), "the details name the document and where to open it in Portol");
    check(!String(blocks[0]?.text || "").includes("__file") && String(blocks[0]?.text || "").length < 6000, "the picture is not inside the text");
    const tasksOnly = await keyFor("no-docs", everything("none", { tasks: "read" }));
    const refused = await callTool(tasksOnly, "portol_retrieve_document", { query: docName, documentId: docId });
    check(refused.data?.result?.isError === true && (refused.data?.result?.content ?? []).every((b: any) => b.type === "text") && toolText(refused).includes("CATEGORY_NOT_ALLOWED"), "a connection without Documents gets neither the details nor the picture");

    // ── The viewer: a PDF page by page, several documents, the inline view ──
    const { PDFDocument, StandardFonts } = await import("pdf-lib");
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 3; i++) pdfDoc.addPage([612, 792]).drawText(`MCP ${tag} lease page ${i}`, { x: 60, y: 700, size: 30, font });
    const pdfName = `MCP ${tag} Lease PDF`;
    const madePdf = await call("POST", "/documents", { name: pdfName, type: "contract", mimeType: "application/pdf", fileData: Buffer.from(await pdfDoc.save()).toString("base64"), extractedData: { leaseEndDate: "2031-08-31" } });
    check(madePdf.status < 300 && !!madePdf.data?.id, `a three-page PDF is on file (${madePdf.status})`);
    const pdfId = madePdf.data?.id as string;
    cleanup(async () => { if (pdfId) await call("DELETE", `/documents/${pdfId}`); });
    const pageOf = async (n?: number) => {
      const r = await callTool(docsKey, "portol_retrieve_document", { query: pdfName, documentId: pdfId, ...(n ? { page: n } : {}) });
      const bl = r.data?.result?.content ?? [];
      const im = bl.find((x: any) => x.type === "image");
      return { types: bl.map((x: any) => x.type).join(","), bytes: im ? Buffer.from(String(im.data), "base64") : null, sc: r.data?.result?.structuredContent, text: toolText(r) };
    };
    const p1 = await pageOf();
    const pic1 = p1.sc?.documents?.[0]?.picture;
    check(p1.types === "text,image" && pic1?.kind === "pdf" && pic1?.page === 1 && pic1?.pageCount === 3, `the PDF's first page comes back as a picture, with its page count (${p1.types}; ${JSON.stringify(pic1)}; ${p1.text.slice(0, 160)})`);
    if (p1.bytes) {
      const meta = await sharp(p1.bytes).metadata(), stats = await sharp(p1.bytes).stats();
      check(meta.format === "jpeg" && Math.max(meta.width || 0, meta.height || 0) === 1568 && stats.channels[0].min < 120, `the page is drawn, text included (${meta.width}×${meta.height}, darkest ${stats.channels[0].min})`);
    }
    const p2 = await pageOf(2);
    check(p2.sc?.documents?.[0]?.picture?.page === 2 && !!p2.bytes && !!p1.bytes && !p2.bytes.equals(p1.bytes), "page 2 is another picture");
    check((p1.sc?.documents?.[0]?.dates ?? []).some((d: any) => d.date === "2031-08-31"), `the document's own date is listed (${JSON.stringify(p1.sc?.documents?.[0]?.dates)})`);

    const both = await callTool(docsKey, "portol_retrieve_document", { query: "x", documentIds: [pdfId, docId, "no-such-id"] });
    const bothBlocks = both.data?.result?.content ?? [];
    const bothSc = both.data?.result?.structuredContent;
    check(bothBlocks.filter((x: any) => x.type === "image").length === 2 && (bothSc?.documents ?? []).map((d: any) => d.id).join(",") === `${pdfId},${docId}` && (bothSc?.notFoundIds ?? []).join(",") === "no-such-id", `two documents asked for together come back together, in order, and the id that is no document is named (${(bothSc?.documents ?? []).length} shown)`);
    check(/may be out of date/.test(toolText(both)) && !/supabase|storage\/v1|token=|signature=|X-Amz/i.test(JSON.stringify(both.data?.result ?? {}).replace(/"data":"[^"]+"/g, "")), "the answer says a document may be out of date, and carries no address of a file");

    const toolDef = ((await mcp(docsKey, "tools/list")).data?.result?.tools ?? []).find((t: any) => t.name === "portol_retrieve_document");
    const viewUri = toolDef?._meta?.ui?.resourceUri;
    check(typeof viewUri === "string" && viewUri.startsWith("ui://") && toolDef?._meta?.["ui/resourceUri"] === viewUri, `the tool names its inline view (${viewUri})`);
    const viewRes = await mcp(docsKey, "resources/read", { uri: viewUri });
    const item = viewRes.data?.result?.contents?.[0];
    check(item?.mimeType === "text/html;profile=mcp-app" && /^<!DOCTYPE html>/.test(String(item?.text || "")) && String(item?.text).includes("ui/notifications/tool-result"), "the view is served as an MCP App page");
    const linksOut = String(item?.text || "").match(/https?:\/\/[a-z0-9.-]+/gi) ?? [];
    check(linksOut.every((u) => u === new URL(MCP_URL).origin), `the page names no address but this deployment's own (${[...new Set(linksOut)].join(", ") || "none"})`);
    check((await mcp(null, "resources/read", { uri: viewUri })).status === 401, "the page is not served without a credential");
  }

  // ── Changing permissions ──────────────────────────────────────────────────
  section("changing permissions and revoking");
  const widened = await call("PATCH", `/connected-apps/${keyId}`, { grant: everything("none", { tasks: "full" }) });
  check(widened.status === 200, `the key's permissions are changed in Settings (${widened.status})`);
  let deleted = await callTool(tasksKey, "portol_delete_task", { title });
  for (let i = 0; i < 6 && deleted.data?.result?.isError !== false; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    deleted = await callTool(tasksKey, "portol_delete_task", { title });
  }
  check(deleted.data?.result?.isError === false, "with full access to tasks the delete succeeds (within seconds of the change)");
  check(!(await appTasks()).some((t) => t.title === title && !t.deletedAt), "the app's task list no longer shows it");

  // ── Activity log ──────────────────────────────────────────────────────────
  section("activity log");
  const log = await call("GET", `/connected-apps/activity?connection=${keyId}&limit=100`);
  const entries: any[] = log.data?.entries ?? [];
  check(log.status === 200 && entries.length > 0, `the key's request history is listed (${entries.length})`);
  const has = (kind: string, status: string, tool: string) => entries.some((e) => e.kind === kind && e.status === status && e.tool === tool);
  check(has("create", "ok", "portol_create_task"), "it shows the task that was created");
  check(has("create", "replayed", "portol_create_task"), "…the repeat that wrote nothing");
  check(has("delete", "ok", "portol_delete_task"), "…the delete");
  check(has("delete", "denied", "portol_delete_task"), "…the delete that was refused");
  check(has("create", "denied", "portol_create_expense"), "…the refused finance write");
  check(has("read", "ok", "portol_search"), "…and what was read");
  check(!JSON.stringify(log.data).includes(tasksKey), "the log never carries a credential");
  const forged = await call("POST", "/audit-log", { action: "mcp.read", entity_type: "tasks", source: "mcp", details: { connectionId: keyId, tool: "forged" } });
  const afterForge = await call("GET", `/connected-apps/activity?connection=${keyId}&limit=100`);
  check(forged.status < 500 && !(afterForge.data?.entries ?? []).some((e: any) => e.tool === "forged"), "a browser cannot add an entry to the log");

  const revoked = await call("DELETE", `/connected-apps/${keyId}`);
  check(revoked.status === 200, `the key is revoked (${revoked.status})`);
  let after = await mcp(tasksKey, "tools/list");
  for (let i = 0; i < 6 && after.status !== 401; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    after = await mcp(tasksKey, "tools/list");
  }
  check(after.status === 401, `the revoked key stops working within seconds (${after.status})`);
  const selfRevoke = await send(meta.revocation_endpoint, form({ token: refreshed.data.refresh_token }));
  check(selfRevoke.status === 200, `an app can disconnect itself (${selfRevoke.status})`);
  let afterSelf = await mcp(refreshed.data.access_token, "tools/list");
  for (let i = 0; i < 6 && afterSelf.status !== 401; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    afterSelf = await mcp(refreshed.data.access_token, "tools/list");
  }
  check(afterSelf.status === 401, `…and its access token stops working (${afterSelf.status})`);
});
