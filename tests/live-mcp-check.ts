// Live check of the MCP server (deployed app, smoke account):
//   npx tsx tests/live-mcp-check.ts
//
// Makes connection keys the way Settings does, then speaks MCP to /api/mcp the
// way an outside AI app does — with the key, never the app session:
//   - no key / a wrong key / an app session token are refused (401);
//   - a read-only key lists read tools only and its write is refused unrun;
//   - a write key creates a task that the APP's own task list then shows, and
//     cannot delete it; a full key deletes it and the app's list agrees;
//   - the key in the address works for apps that cannot send a header;
//   - a revoked key stops working.
// Holds the smoke account's gate lock while it writes (runWorkflowCheck) and
// goes through fetchWithRateLimitRetry.
import { fetchWithRateLimitRetry, getSmokeToken } from "./smoke/fixture/api";
import { UI_BASE } from "./smoke/fixture/account";
import { runWorkflowCheck, detail } from "./helpers/live-workflow";

const MCP_URL = `${UI_BASE}/api/mcp`;
let rpcId = 0;

async function mcp(url: string, key: string | null, method: string, params?: any): Promise<{ status: number; data: any }> {
  const { response } = await fetchWithRateLimitRetry(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) }),
  });
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}
const callTool = (key: string, name: string, args: any = {}, url = MCP_URL) => mcp(url, key, "tools/call", { name, arguments: args });
/** A tool result's text; a response with no result throws rather than reading as empty. */
function toolText(r: { status: number; data: any }): string {
  const block = r.data?.result?.content?.[0];
  if (!block || typeof block.text !== "string") throw new Error(`not a tool result: ${detail(r)}`);
  return block.text;
}

runWorkflowCheck("live-mcp-check", async ({ tag, check, call, cleanup, section }) => {
  const title = `MCP ${tag} check task`;
  const madeKeys: string[] = [];
  cleanup(async () => { for (const id of madeKeys) await call("DELETE", `/api/mcp-keys/${id}`); });
  cleanup(async () => {
    const tasks = await call("GET", "/api/tasks");
    for (const t of (Array.isArray(tasks.data) ? tasks.data : []).filter((x: any) => x.title === title)) await call("DELETE", `/api/tasks/${t.id}`);
  });
  const makeKey = async (access: string) => {
    const r = await call("POST", "/api/mcp-keys", { name: `${tag} ${access}`, access });
    check(r.status === 201 && typeof r.data?.token === "string", `a ${access} key is made (${r.status})`);
    madeKeys.push(r.data.key.id);
    return { id: r.data.key.id as string, token: r.data.token as string };
  };

  section("who may connect");
  const noKey = await mcp(MCP_URL, null, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "1" } });
  check(noKey.status === 401, `no key is refused (${noKey.status})`);
  const wrong = await mcp(MCP_URL, "portol_bm9wZQ.not-a-real-key-not-a-real-key-not-a-real", "tools/list");
  check(wrong.status === 401, `a wrong key is refused (${wrong.status})`);
  const session = await mcp(MCP_URL, await getSmokeToken(), "tools/list");
  check(session.status === 401, `the app's own session token is not a connection key (${session.status})`);

  section("a read-only key");
  const read = await makeKey("read");
  const listed = await call("GET", "/api/mcp-keys");
  check(listed.status === 200 && !JSON.stringify(listed.data).includes(read.token), "the key list never carries a key");
  const init = await mcp(MCP_URL, read.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live", version: "1" } });
  check(init.status === 200 && init.data?.result?.serverInfo?.name === "portol-mcp-server", `initialize answers (${detail(init)})`);
  const readTools = await mcp(MCP_URL, read.token, "tools/list");
  const readNames: string[] = (readTools.data?.result?.tools ?? []).map((t: any) => t.name);
  check(readNames.includes("portol_search") && readNames.length > 10, `read tools are listed (${readNames.length})`);
  check(!readNames.includes("portol_create_task"), "a read-only key is shown no write tool");
  const refusedWrite = await callTool(read.token, "portol_create_task", { title });
  check(refusedWrite.data?.result?.isError === true && toolText(refusedWrite).includes("ACCESS_NOT_ALLOWED"), "a read-only key's write is refused");
  const afterRefusal = await call("GET", "/api/tasks");
  check(Array.isArray(afterRefusal.data) && !afterRefusal.data.some((t: any) => t.title === title), "…and nothing was written");
  const summary = await callTool(read.token, "portol_get_summary", { entity_type: "tasks" });
  check(summary.data?.result?.isError === false, `a read tool answers (${toolText(summary).slice(0, 80)})`);

  section("a write key");
  const write = await makeKey("write");
  const created = await callTool(write.token, "portol_create_task", { title });
  check(created.data?.result?.isError === false, `create_task succeeds (${toolText(created).slice(0, 120)})`);
  const appTasks = await call("GET", "/api/tasks");
  const stored = Array.isArray(appTasks.data) ? appTasks.data.find((t: any) => t.title === title) : null;
  check(!!stored, "the app's own task list shows the task the MCP call made");
  const viaMcp = await callTool(write.token, "portol_query_tasks", {});
  check(toolText(viaMcp).includes(title), "an MCP read finds it too");
  const noDelete = await callTool(write.token, "portol_delete_task", { title });
  check(noDelete.data?.result?.isError === true && toolText(noDelete).includes("ACCESS_NOT_ALLOWED"), "a write key cannot delete");
  const still = await call("GET", "/api/tasks");
  check(Array.isArray(still.data) && still.data.some((t: any) => t.title === title), "…and the task is still there");

  section("a full key, sent in the address");
  const full = await makeKey("full");
  const inAddress = `${MCP_URL}/${full.token}`;
  const allTools = await mcp(`${inAddress}?tools=all`, null, "tools/list");
  check((allTools.data?.result?.tools ?? []).length > 100, `?tools=all lists every tool (${(allTools.data?.result?.tools ?? []).length})`);
  const deleted = await callTool("", "portol_delete_task", { title }, inAddress);
  check(deleted.data?.result?.isError === false, `delete_task succeeds (${toolText(deleted).slice(0, 120)})`);
  const gone = await call("GET", "/api/tasks");
  check(Array.isArray(gone.data) && !gone.data.some((t: any) => t.title === title && !t.deletedAt), "the app's task list no longer shows it");

  section("revoking");
  const revoked = await call("DELETE", `/api/mcp-keys/${read.id}`);
  check(revoked.status === 200, `the read key is revoked (${revoked.status})`);
  // A checked key is trusted for up to a minute per server instance.
  let after = await mcp(MCP_URL, read.token, "tools/list");
  for (let i = 0; i < 7 && after.status !== 401; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    after = await mcp(MCP_URL, read.token, "tools/list");
  }
  check(after.status === 401, `the revoked key stops working within about a minute (${after.status})`);
});
