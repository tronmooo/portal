// The MCP endpoint, used by the OFFICIAL MCP client library over real HTTP —
// the same client code Claude, Cursor and other MCP apps are built on. If this
// passes, a standard client can connect, list the tools and call them.
import { describe, it, expect, afterEach } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startHarness, type Harness } from "./helpers/route-harness";

let h: Harness | null = null;
let client: Client | null = null;
afterEach(async () => { try { await client?.close(); } catch { /* closed */ } client = null; await h?.close(); h = null; });

async function connect(path = "/api/mcp") {
  h = await startHarness();
  client = new Client({ name: "portol-conformance", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}${path}`)));
  return { h, client };
}
const text = (r: any): string => {
  expect(r.content).toHaveLength(1);
  return String(r.content[0].text);
};

describe("official MCP client ↔ /api/mcp", () => {
  it("connects, reads the server's identity and instructions, and lists schema-valid tools", async () => {
    const { client } = await connect();
    expect(client.getServerVersion()?.name).toBe("portol-mcp-server");
    expect(client.getInstructions()).toMatch(/Portol/);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(30);
    expect(tools.map((t) => t.name)).toContain("portol_create_task");
  });

  it("lists every tool with ?tools=all — the client accepts all of their schemas", async () => {
    const { client } = await connect("/api/mcp?tools=all");
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(100);
  });

  it("calls a write tool and a read tool; the write is stored and read back", async () => {
    const { h, client } = await connect();
    const made: any = await client.callTool({ name: "portol_create_task", arguments: { title: "Official client task" } });
    expect(made.isError, text(made)).toBeFalsy();
    expect(h.db.tasks.map((t: any) => t.title)).toContain("Official client task");
    const read: any = await client.callTool({ name: "portol_query_tasks", arguments: {} });
    expect(read.isError).toBeFalsy();
    expect(text(read)).toContain("Official client task");
  });

  it("a tool error reaches the client as a result it can show the model, not an exception", async () => {
    const { client } = await connect();
    const r: any = await client.callTool({ name: "portol_no_such_tool", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/No tool named/);
  });

  it("connects with a personal API key in the Authorization header and is held to its permissions", async () => {
    h = await startHarness();
    const grant = { categories: { tasks: "write" }, profiles: "all" };
    const made = await h.api("POST", "/api/connected-apps/keys", { name: "Official client", grant });
    expect(made.status).toBe(201);
    client = new Client({ name: "portol-conformance", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${made.data.token}` } } }));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("portol_create_task");
    expect(names).not.toContain("portol_create_expense");
    const ok: any = await client.callTool({ name: "portol_create_task", arguments: { title: "Keyed client task" } });
    expect(ok.isError, text(ok)).toBeFalsy();
    const no: any = await client.callTool({ name: "portol_create_expense", arguments: { description: "x", amount: 1 } });
    expect(no.isError).toBe(true);
    expect(text(no)).toContain("CATEGORY_NOT_ALLOWED");
    // The session id the server named at initialize rides on the client's later requests.
    expect(h.db.auditLog?.some((r: any) => r.details?.tool === "portol_create_task" && r.details?.connectionName === "Official client")).toBe(true);
  });

  it("a wrong credential fails the connection with an authorization error, not a hang", async () => {
    h = await startHarness();
    client = new Client({ name: "portol-conformance", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${h.base}/api/mcp`), { requestInit: { headers: { Authorization: "Bearer portol_key_bm9wZQ.not-a-real-key-not-a-real-key-not-a-real" } } });
    await expect(client.connect(transport)).rejects.toThrow();
  });
});
