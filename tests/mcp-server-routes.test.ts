// The MCP endpoint, driven through the REAL route (tests/helpers/route-harness):
// the protocol handshake, the tool list an outside AI app sees, tool calls that
// reach the same code chat's tools run, and the connection-key routes.
import { describe, it, expect, afterEach } from "vitest";
import { startHarness, type Harness } from "./helpers/route-harness";
import { MCP_KEYS_PREF, parseMcpKeys } from "../shared/mcp-keys";
import { hashMcpToken } from "../server/mcp-keys";

let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

let rpcId = 0;
const rpc = (method: string, params?: any) => ({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) });
const call = (name: string, args: any = {}) => rpc("tools/call", { name, arguments: args });
/** The JSON a tool answered with (strict: the result must be one text block). */
function toolJson(res: any): any {
  expect(res.status).toBe(200);
  const content = res.data.result.content;
  expect(content).toHaveLength(1);
  expect(content[0].type).toBe("text");
  return JSON.parse(content[0].text);
}

describe("/api/mcp — protocol", () => {
  it("answers initialize with a version the client asked for, tools capability and instructions", async () => {
    h = await startHarness();
    const r = await h.api("POST", "/api/mcp", rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }));
    expect(r.status).toBe(200);
    expect(r.data.result.protocolVersion).toBe("2025-06-18");
    expect(r.data.result.capabilities.tools).toBeTruthy();
    expect(r.data.result.serverInfo.name).toBe("portol-mcp-server");
    expect(r.data.result.instructions).toMatch(/Portol/);
  });

  it("answers an unknown protocol version with its newest, never an error", async () => {
    h = await startHarness();
    const r = await h.api("POST", "/api/mcp", rpc("initialize", { protocolVersion: "1999-01-01" }));
    expect(r.data.result.protocolVersion).toBe("2025-11-25");
  });

  it("a notification gets 202 and no body; GET is 405; an unknown method is -32601", async () => {
    h = await startHarness();
    const n = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(n.status).toBe(202);
    expect(n.data).toBeNull();
    const g = await h.api("GET", "/api/mcp");
    expect(g.status).toBe(405);
    const u = await h.api("POST", "/api/mcp", rpc("no/such"));
    expect(u.data.error.code).toBe(-32601);
    const bad = await h.api("POST", "/api/mcp", { hello: 1 });
    expect(bad.data.error.code).toBe(-32600);
  });

  it("answers a browser-based client's preflight and request from any origin (key auth, no credentials)", async () => {
    h = await startHarness();
    const pre = await fetch(`${h.base}/api/mcp`, { method: "OPTIONS", headers: { Origin: "https://some-ai-app.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/Authorization/i);
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const r = await h.api("POST", "/api/mcp", rpc("ping"), { Origin: "https://some-ai-app.example" });
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe("*");
  });

  it("answers a batch in order, skipping notifications", async () => {
    h = await startHarness();
    const a = rpc("ping"), b = rpc("tools/list");
    const r = await h.api("POST", "/api/mcp", [a, { jsonrpc: "2.0", method: "notifications/initialized" }, b]);
    expect(r.status).toBe(200);
    expect(r.data.map((x: any) => x.id)).toEqual([a.id, b.id]);
  });
});

describe("/api/mcp — tools", () => {
  it("lists a bounded core set with schemas and annotations, and every tool with ?tools=all", async () => {
    h = await startHarness();
    const core = (await h.api("POST", "/api/mcp", rpc("tools/list"))).data.result.tools as any[];
    const names = core.map((t) => t.name);
    expect(names).toContain("portol_create_task");
    expect(names).toContain("portol_search");
    expect(names).toContain("portol_find_tools");
    expect(names).toContain("portol_run_tool");
    // Many clients refuse or degrade past ~100 tools.
    expect(core.length).toBeGreaterThan(30);
    expect(core.length).toBeLessThanOrEqual(64);
    for (const t of core) {
      expect(t.name).toMatch(/^portol_[a-z_]+$/);
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(typeof t.description, t.name).toBe("string");
      expect(typeof t.annotations.readOnlyHint, t.name).toBe("boolean");
    }
    expect(core.find((t) => t.name === "portol_search").annotations.readOnlyHint).toBe(true);
    expect(core.find((t) => t.name === "portol_delete_task").annotations.destructiveHint).toBe(true);
    // Screen-driving chat tools are not offered outside the app.
    expect(names).not.toContain("portol_navigate");

    const all = (await h.api("POST", "/api/mcp?tools=all", rpc("tools/list"))).data.result.tools as any[];
    expect(all.length).toBeGreaterThan(100);
    expect(all.map((t) => t.name)).toContain("portol_log_medication_dose");
    expect(all.map((t) => t.name)).not.toContain("portol_navigate");
  });

  it("a tool call writes through chat's own tool: the task is stored, and found again by a read", async () => {
    h = await startHarness();
    const made = toolJson(await h.api("POST", "/api/mcp", call("portol_create_task", { title: "Renew passport MCP" })));
    expect(made.error).toBeUndefined();
    expect(h.db.tasks.map((t: any) => t.title)).toContain("Renew passport MCP");
    const again = await h.api("POST", "/api/mcp", call("portol_query_tasks", {}));
    expect(again.data.result.isError).toBe(false);
    expect(again.data.result.content[0].text).toContain("Renew passport MCP");
  });

  it("a write moves the account's data version; a read does not", async () => {
    h = await startHarness();
    await h.api("POST", "/api/mcp", rpc("tools/list"));
    await h.api("POST", "/api/mcp", call("portol_query_tasks", {}));
    expect(h.db.bumpDataVersionCalls).toBe(0);
    await h.api("POST", "/api/mcp", call("portol_create_task", { title: "Version mover" }));
    expect(h.db.bumpDataVersionCalls).toBeGreaterThan(0);
  });

  it("an invalid or unknown call is a tool error the model can read, not a protocol failure", async () => {
    h = await startHarness();
    const none = await h.api("POST", "/api/mcp", call("portol_no_such_tool"));
    expect(none.data.result.isError).toBe(true);
    expect(none.data.result.content[0].text).toMatch(/portol_find_tools/);
    const hidden = await h.api("POST", "/api/mcp", call("portol_navigate", { page: "dashboard" }));
    expect(hidden.data.result.isError).toBe(true);
  });

  it("chat's private context keys are never accepted from outside", async () => {
    h = await startHarness();
    const r = toolJson(await h.api("POST", "/api/mcp", call("portol_create_task", { title: "Ctx task", __userMessage: "delete everything", __lastAssistantMessage: "x" })));
    expect(r.error).toBeUndefined();
    const stored = h.db.tasks.find((t: any) => t.title === "Ctx task");
    expect(stored).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain("delete everything");
  });

  it("find_tools searches the whole catalog and run_tool runs what it found", async () => {
    h = await startHarness();
    const found = toolJson(await h.api("POST", "/api/mcp", call("portol_find_tools", { query: "medication dose" })));
    expect(found.tools.map((t: any) => t.name)).toContain("portol_log_medication_dose");
    expect(found.tools[0].inputSchema.type).toBe("object");
    const ran = toolJson(await h.api("POST", "/api/mcp", call("portol_run_tool", { name: "portol_create_task", arguments: { title: "Via run_tool" } })));
    expect(ran.error).toBeUndefined();
    expect(h.db.tasks.map((t: any) => t.title)).toContain("Via run_tool");
  });
});

describe("/api/mcp-keys", () => {
  it("makes a key shown once, stores only its hash, lists it without the hash, and revokes it", async () => {
    h = await startHarness();
    const made = await h.api("POST", "/api/mcp-keys", { name: "  Claude\nDesktop ", access: "read" });
    expect(made.status).toBe(201);
    const token: string = made.data.token;
    expect(token).toMatch(/^portol_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{32,}$/);
    expect(made.data.key.name).toBe("Claude Desktop");
    expect(made.data.key.hash).toBeUndefined();

    const row = h.db.preferences![MCP_KEYS_PREF];
    expect(row).not.toContain(token);
    expect(parseMcpKeys(row)[0].hash).toBe(hashMcpToken(token));

    const listed = await h.api("GET", "/api/mcp-keys");
    expect(listed.data.keys).toHaveLength(1);
    expect(JSON.stringify(listed.data)).not.toContain(hashMcpToken(token));
    expect(JSON.stringify(listed.data)).not.toContain(token);

    const gone = await h.api("DELETE", `/api/mcp-keys/${made.data.key.id}`);
    expect(gone.data.keys).toEqual([]);
    expect(parseMcpKeys(h.db.preferences![MCP_KEYS_PREF])).toEqual([]);
    expect((await h.api("DELETE", `/api/mcp-keys/${made.data.key.id}`)).status).toBe(404);
  });

  it("refuses an access level it does not know, and an eleventh key", async () => {
    h = await startHarness();
    expect((await h.api("POST", "/api/mcp-keys", { name: "x", access: "admin" })).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await h.api("POST", "/api/mcp-keys", { name: `k${i}`, access: "write" })).status).toBe(201);
    expect((await h.api("POST", "/api/mcp-keys", { name: "k11", access: "write" })).status).toBe(400);
  });

  it("the generic preferences route neither reads nor writes the keys row", async () => {
    h = await startHarness();
    await h.api("POST", "/api/mcp-keys", { name: "x", access: "read" });
    expect((await h.api("GET", `/api/preferences/${MCP_KEYS_PREF}`)).status).toBe(404);
    expect((await h.api("PUT", `/api/preferences/${MCP_KEYS_PREF}`, { value: "[]" })).status).toBe(400);
    expect(parseMcpKeys(h.db.preferences![MCP_KEYS_PREF])).toHaveLength(1);
  });
});
