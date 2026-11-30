// MCP connection keys and what a connection may do: the pure rules
// (shared/mcp-keys.ts), checking a key (server/mcp-keys.ts), the access gate in
// the protocol (server/mcp-server.ts) and the key check in front of /api/mcp
// (server/auth.ts).
import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import {
  MCP_KEYS_PREF, accessAllows, formatMcpToken, parseMcpKeys, parseMcpToken, serializeMcpKeys, type StoredMcpKey,
} from "../shared/mcp-keys";
import { authenticateMcpToken, clearMcpAuthCache, hashMcpToken, mcpTokenFromRequest } from "../server/mcp-keys";
import { buildMcpCatalog, handleMcpBody, listedTools, type McpContext } from "../server/mcp-server";
import { TOOL_DEFINITIONS, READ_ONLY_TOOLS } from "../server/ai-engine";

const USER = "3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b";
const SECRET = "A".repeat(43);

function keyRow(token: string, over: Partial<StoredMcpKey> = {}): StoredMcpKey {
  return { id: "k1", name: "Test", access: "write", hash: hashMcpToken(token), hint: token.slice(-4), createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(), ...over };
}
function storeWith(keys: StoredMcpKey[] | "fail") {
  const prefs: Record<string, string> = keys === "fail" ? {} : { [MCP_KEYS_PREF]: serializeMcpKeys(keys) };
  let reads = 0;
  const store: any = {
    getPreference: async (k: string) => { reads++; if (keys === "fail") throw new Error("db down"); return prefs[k] ?? null; },
    setPreference: async (k: string, v: string) => { prefs[k] = v; },
    acquireUserLock: async () => true,
    releaseUserLock: async () => {},
  };
  return { store, prefs, reads: () => reads };
}

afterEach(() => { clearMcpAuthCache(); vi.unstubAllEnvs(); });

describe("connection key format", () => {
  it("a token names its account and round-trips", () => {
    const token = formatMcpToken(USER, SECRET)!;
    expect(token.startsWith("portol_")).toBe(true);
    expect(parseMcpToken(token)).toEqual({ userId: USER });
  });
  it("anything not shaped like a key names no account", () => {
    for (const bad of ["", "portol_", "Bearer x", `portol_${SECRET}`, "portol_abc.short", `portol_!!!.${SECRET}`, `xportol_YWJj.${SECRET}`]) {
      expect(parseMcpToken(bad), bad).toBeNull();
    }
  });
  it("a stored row with an unusable entry drops that entry, never guesses it", () => {
    const good = keyRow(formatMcpToken(USER, SECRET)!);
    const rows = parseMcpKeys(JSON.stringify([good, { id: "x", hash: "nothex", access: "full" }, { id: "y", hash: good.hash, access: "root" }, null]));
    expect(rows.map((r) => r.id)).toEqual(["k1"]);
    expect(parseMcpKeys("not json")).toEqual([]);
    expect(parseMcpKeys(null)).toEqual([]);
  });
});

describe("checking a key", () => {
  it("accepts the stored key and answers with its account and access", async () => {
    const token = formatMcpToken(USER, SECRET)!;
    const { store } = storeWith([keyRow(token, { access: "read" })]);
    expect(await authenticateMcpToken(token, () => store, Date.now(), true)).toEqual({ userId: USER, keyId: "k1", access: "read" });
  });
  it("refuses another secret for the same account, and a revoked key once the short cache passes", async () => {
    const token = formatMcpToken(USER, SECRET)!;
    const other = formatMcpToken(USER, "B".repeat(43))!;
    const s = storeWith([keyRow(token)]);
    expect(await authenticateMcpToken(other, () => s.store, Date.now(), true)).toBeNull();
    const t0 = Date.now();
    expect(await authenticateMcpToken(token, () => s.store, t0, true)).not.toBeNull();
    s.prefs[MCP_KEYS_PREF] = "[]"; // revoked
    expect(await authenticateMcpToken(token, () => s.store, t0 + 61_000, true)).toBeNull();
  });
  it("an id that is not an account id is refused without a database read", async () => {
    const token = formatMcpToken("not-a-uuid", SECRET)!;
    const s = storeWith([keyRow(token)]);
    expect(await authenticateMcpToken(token, () => s.store, Date.now(), true)).toBeNull();
    expect(s.reads()).toBe(0);
  });
  it("a failed lookup throws: it is never 'no such key'", async () => {
    const token = formatMcpToken(USER, SECRET)!;
    await expect(authenticateMcpToken(token, () => storeWith("fail").store, Date.now(), true)).rejects.toThrow();
  });
  it("reads the key from the Authorization header, else from /mcp/<key>", () => {
    expect(mcpTokenFromRequest({ authorization: "Bearer abc" }, "/mcp")).toBe("abc");
    expect(mcpTokenFromRequest({}, "/mcp/portol_x.y")).toBe("portol_x.y");
    expect(mcpTokenFromRequest({}, "/mcp")).toBeNull();
    expect(mcpTokenFromRequest({ authorization: "Basic abc" }, "/mcp")).toBeNull();
  });
});

describe("what a connection may do", () => {
  const catalog = buildMcpCatalog(TOOL_DEFINITIONS as any, READ_ONLY_TOOLS);
  const ctx = (access: McpContext["access"], runTool = vi.fn(async () => ({ success: true }))) =>
    ({ ctx: { access, allTools: true, catalog, runTool } as McpContext, runTool });
  const call = (name: string, args: any = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

  it("the rule: reads for everyone, writes from 'write', deletes only for 'full'", () => {
    expect(accessAllows("read", { readOnly: true, destructive: false })).toBe(true);
    expect(accessAllows("read", { readOnly: false, destructive: false })).toBe(false);
    expect(accessAllows("write", { readOnly: false, destructive: false })).toBe(true);
    expect(accessAllows("write", { readOnly: false, destructive: true })).toBe(false);
    expect(accessAllows("full", { readOnly: false, destructive: true })).toBe(true);
  });

  it("a read-only connection is shown no write tool; a write connection no delete tool", () => {
    const read = listedTools(catalog, "read", true);
    expect(read.length).toBeGreaterThan(20);
    expect(read.every((t) => t.readOnly)).toBe(true);
    const write = listedTools(catalog, "write", true).map((t) => t.name);
    expect(write).toContain("portol_create_task");
    expect(write.filter((n) => n.startsWith("portol_delete_"))).toEqual([]);
    expect(write).not.toContain("portol_merge_profiles");
    expect(write).not.toContain("portol_undo_last_action");
    expect(listedTools(catalog, "full", true).map((t) => t.name)).toContain("portol_delete_task");
  });

  it("every delete tool in the catalog is marked destructive", () => {
    const deletes = catalog.filter((t) => t.name.startsWith("portol_delete_"));
    expect(deletes.length).toBeGreaterThan(10);
    expect(deletes.filter((t) => !t.destructive || t.readOnly).map((t) => t.name)).toEqual([]);
  });

  it("a call the access does not allow is refused BEFORE the tool runs — directly and through run_tool", async () => {
    for (const [access, name, args] of [
      ["read", "portol_create_task", { title: "x" }],
      ["write", "portol_delete_task", { title: "x" }],
      ["write", "portol_manage_document", { action: "delete", documentId: "d1" }],
      ["read", "portol_run_tool", { name: "portol_create_task", arguments: { title: "x" } }],
      ["write", "portol_run_tool", { name: "delete_task", arguments: { title: "x" } }],
    ] as const) {
      const { ctx: c, runTool } = ctx(access);
      const r: any = (await handleMcpBody(call(name, args), c)).body;
      expect(r.result.isError, `${access} ${name}`).toBe(true);
      expect(r.result.content[0].text).toContain("ACCESS_NOT_ALLOWED");
      expect(runTool, `${access} ${name}`).not.toHaveBeenCalled();
    }
  });

  it("an allowed call runs the chat tool with the arguments, and a failed result is isError", async () => {
    const ok = ctx("write");
    const r: any = (await handleMcpBody(call("portol_manage_document", { action: "rename", documentId: "d1" }), ok.ctx)).body;
    expect(r.result.isError).toBe(false);
    expect(ok.runTool).toHaveBeenCalledWith("manage_document", { action: "rename", documentId: "d1" });

    const failing = ctx("full", vi.fn(async () => ({ error: "No task found" })));
    const f: any = (await handleMcpBody(call("portol_delete_task", { title: "x" }), failing.ctx)).body;
    expect(f.result.isError).toBe(true);
    const notStored = ctx("full", vi.fn(async () => ({ success: false, notApplied: ["amount"] })));
    expect(((await handleMcpBody(call("portol_update_task", { title: "x" }), notStored.ctx)).body as any).result.isError).toBe(true);
  });

  it("an internal failure never sends its message outside", async () => {
    const boom = ctx("full", vi.fn(async () => { throw new Error("relation \"secret_table\" does not exist"); }));
    const r: any = (await handleMcpBody(call("portol_create_task", { title: "x" }), boom.ctx)).body;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).not.toContain("secret_table");
  });

  it("a long result is cut and says so", async () => {
    const big = ctx("read", vi.fn(async () => ({ rows: "x".repeat(60_000) })));
    const r: any = (await handleMcpBody(call("portol_search", { query: "x" }), big.ctx)).body;
    expect(r.result.content[0].text.length).toBeLessThan(26_000);
    expect(r.result.content[0].text).toMatch(/cut at 25000/);
  });
});

describe("the key check in front of /api/mcp", () => {
  async function serve() {
    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    const { authMiddleware } = await import("../server/auth");
    const app = express();
    app.use(express.json());
    app.use("/api", authMiddleware);
    const seen: string[] = [];
    app.all("/api/mcp", (req, res) => { seen.push(req.method); res.json({ reached: true, userId: (req as any).userId ?? null }); });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, seen, close: () => new Promise((r) => server.close(r)) };
  }

  it("no key, a malformed key and an app-style token are all 401 with WWW-Authenticate; nothing reaches the route", async () => {
    const s = await serve();
    try {
      for (const headers of [{}, { Authorization: "Bearer nope" }, { Authorization: `Bearer ${"x".repeat(200)}` }] as Record<string, string>[]) {
        const r = await fetch(`${s.base}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
        expect(r.status).toBe(401);
        expect(r.headers.get("www-authenticate")).toMatch(/Bearer/);
        expect((await r.json()).error.code).toBe(-32001);
      }
      const inPath = await fetch(`${s.base}/api/mcp/portol_bogus.key`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(inPath.status).toBe(401);
      expect(s.seen).toEqual([]);
    } finally { await s.close(); }
  });

  it("a CORS preflight passes without a key", async () => {
    const s = await serve();
    try {
      const r = await fetch(`${s.base}/api/mcp`, { method: "OPTIONS" });
      expect(r.status).toBe(200);
      expect(s.seen).toEqual(["OPTIONS"]);
    } finally { await s.close(); }
  });

  it("repeated wrong keys from one address are told to wait", async () => {
    const s = await serve();
    try {
      let last = 0;
      for (let i = 0; i < 25; i++) {
        last = (await fetch(`${s.base}/api/mcp`, { method: "POST", headers: { Authorization: "Bearer wrong-key" }, body: "" })).status;
      }
      expect(last).toBe(429);
    } finally { await s.close(); }
  });
});
