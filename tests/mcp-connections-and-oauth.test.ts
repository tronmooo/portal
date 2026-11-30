// Connect to Portol end to end through the REAL routes (tests/helpers/route-harness):
// discovery, registration, the approval, the code exchange with PKCE, refresh
// rotation, revocation — and then /api/mcp opened by the credentials that
// produced, held to the grant, logged, and safe to retry.
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createHash, randomBytes } from "crypto";
import { startHarness, type Harness } from "./helpers/route-harness";
import { MCP_CONNECTIONS_PREF, encodeOAuthClient, parseConnectionsRow } from "../shared/mcp-connections";
import { clearMcpAuthCache, hashMcpToken } from "../server/mcp-connections";
import { resetMcpBadCredentialCounts } from "../server/mcp-routes";
import { publicBaseUrl } from "../server/mcp-oauth";

let h: Harness;
beforeEach(async () => { clearMcpAuthCache(); resetMcpBadCredentialCounts(); h = await startHarness(); });
afterEach(async () => { await h.close(); });

const REDIRECT = "https://app.example/callback";
const grantOf = (level: string, over: Record<string, string> = {}, profiles: any = "all") => ({
  categories: { tasks: level, calendar: level, finance: level, assets: level, trackers: level, journal: level, documents: level, people: level, ...over },
  profiles,
});
const formPost = async (path: string, body: Record<string, string>) => {
  const r = await fetch(`${h.base}${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null, headers: r.headers };
};
let rpcId = 0;
async function mcp(token: string | null, method: string, params?: any, extra: { session?: string; id?: number; path?: string } = {}) {
  const r = await fetch(`${h.base}${extra.path ?? "/api/mcp"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.session ? { "Mcp-Session-Id": extra.session } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: extra.id ?? ++rpcId, method, ...(params ? { params } : {}) }),
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null, headers: r.headers };
}
const tool = (token: string, name: string, args: any = {}, extra: { session?: string; id?: number } = {}) => mcp(token, "tools/call", { name, arguments: args }, extra);
/** The JSON a tool answered with (strict: a response with no result throws). */
const toolJson = (r: any) => JSON.parse(r.data.result.content[0].text);

/** A client id is what registration would answer (it is stateless): the route itself is exercised once, below. */
async function register(name = "Test App", uris = [REDIRECT]) {
  return encodeOAuthClient({ name, redirectUris: uris })!;
}
async function approve(clientId: string, grant: any, redirect = REDIRECT) {
  const verifier = randomBytes(40).toString("base64url");
  const q = { client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "st-1" };
  const r = await h.api("POST", "/api/oauth/approve", { ...q, grant });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  const back = new URL(r.data.redirect);
  return { code: back.searchParams.get("code")!, verifier, back, q };
}
async function connect(grant: any, name = "Test App") {
  const clientId = await register(name);
  const a = await approve(clientId, grant);
  const tok = await formPost("/api/oauth/token", { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId, redirect_uri: REDIRECT });
  expect(tok.status, JSON.stringify(tok.data)).toBe(200);
  return { clientId, access: tok.data.access_token as string, refresh: tok.data.refresh_token as string, tok: tok.data };
}
const stored = () => parseConnectionsRow(h.db.preferences?.[MCP_CONNECTIONS_PREF]);
const activity = () => (h.db.auditLog || []).filter((r: any) => r.source === "mcp");

describe("discovery and registration", () => {
  it("serves the two metadata documents an MCP client looks for, at the paths it tries", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp"]) {
      const r = await h.api("GET", path);
      expect(r.status).toBe(200);
      expect(r.data.resource).toBe(`${h.base}/api/mcp`);
      expect(r.data.authorization_servers).toEqual([h.base]);
      expect(r.data.bearer_methods_supported).toEqual(["header"]);
    }
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api/mcp", "/.well-known/openid-configuration"]) {
      const r = await h.api("GET", path);
      expect(r.status).toBe(200);
      expect(r.data.issuer).toBe(h.base);
      expect(r.data.authorization_endpoint).toBe(`${h.base}/oauth/authorize`);
      expect(r.data.code_challenge_methods_supported).toEqual(["S256"]);
      expect(r.data.token_endpoint_auth_methods_supported).toEqual(["none"]);
      expect(r.data.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    }
  });

  it("a host this server does not serve reads as production in the metadata", () => {
    const req = (host: string, protocol = "https") => ({ get: (h: string) => (h.toLowerCase() === "host" ? host : undefined), protocol }) as any;
    expect(publicBaseUrl(req("evil.example"))).toBe("https://portol.me");
    expect(publicBaseUrl(req("portol.me.evil.example"))).toBe("https://portol.me");
    expect(publicBaseUrl(req("portol.me"))).toBe("https://portol.me");
    expect(publicBaseUrl(req("portal-git-x-team.vercel.app", "http"))).toBe("https://portal-git-x-team.vercel.app");
    expect(publicBaseUrl(req("127.0.0.1:5199", "http"))).toBe("http://127.0.0.1:5199");
  });

  it("an unauthenticated MCP request is 401 and says where the metadata is", async () => {
    const r = await mcp("portol_key_bm9wZQ.not-a-real-key-not-a-real-key-not-a-real", "tools/list");
    expect(r.status).toBe(401);
    const www = r.headers.get("www-authenticate") || "";
    expect(www).toContain(`resource_metadata="${h.base}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(www).toContain('error="invalid_token"');
  });

  it("registers a public client and stores nothing; refuses secrets and unsafe redirects", async () => {
    const ok = await h.api("POST", "/api/oauth/register", { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(ok.status).toBe(201);
    expect(ok.data).toMatchObject({ client_name: "Claude", token_endpoint_auth_method: "none", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(ok.data.client_secret).toBeUndefined();
    expect(ok.data.client_id).toBe(encodeOAuthClient({ name: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] }));
    expect(h.db.preferences?.[MCP_CONNECTIONS_PREF]).toBeUndefined();
    for (const bad of [{ redirect_uris: [] }, { redirect_uris: ["javascript:alert(1)"] }, { redirect_uris: ["http://evil.example/cb"] }, { redirect_uris: ["https://a/b"], token_endpoint_auth_method: "client_secret_basic" }, { redirect_uris: "https://a/b" }, {}]) {
      const r = await h.api("POST", "/api/oauth/register", bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    // No session, no user data written, so no account's caches or versions move.
    expect(h.db.bumpDataVersionCalls).toBe(0);
  });
});

describe("the Connect screen's two calls", () => {
  it("authorize-info names the app and where it returns, and writes nothing", async () => {
    const clientId = await register("Claude", ["https://claude.ai/cb"]);
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: "https://claude.ai/cb", response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256", state: "s" });
    const r = await h.api("GET", `/api/oauth/authorize-info?${q}`);
    expect(r.status).toBe(200);
    expect(r.data.client).toEqual({ name: "Claude", returnsTo: "claude.ai", returnsToKind: "web" });
    expect(new URL(r.data.deny).searchParams.get("error")).toBe("access_denied");
    expect(new URL(r.data.deny).searchParams.get("state")).toBe("s");
    expect(h.db.preferences?.[MCP_CONNECTIONS_PREF]).toBeUndefined();
  });

  it("an unregistered client or redirect gets an error and NO address to send the person to", async () => {
    const clientId = await register("Claude", ["https://claude.ai/cb"]);
    const base = { response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" };
    for (const q of [
      { ...base, client_id: "pc_bogus", redirect_uri: "https://evil.example/cb" },
      { ...base, client_id: clientId, redirect_uri: "https://evil.example/cb" },
      { ...base, client_id: clientId, redirect_uri: "https://claude.ai/cb/../evil" },
    ]) {
      const r = await h.api("GET", `/api/oauth/authorize-info?${new URLSearchParams(q as any)}`);
      expect(r.status).toBe(400);
      expect(r.data.redirect).toBeNull();
      const a = await h.api("POST", "/api/oauth/approve", { ...q, grant: grantOf("full") });
      expect(a.status).toBe(400);
      expect(a.data.redirect).toBeNull();
    }
    expect(stored().codes).toEqual([]);
  });

  it("a request without PKCE S256 is refused back to the app, and no code is made", async () => {
    const clientId = await register();
    for (const q of [
      { client_id: clientId, redirect_uri: REDIRECT, response_type: "code" },
      { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "plain" },
      { client_id: clientId, redirect_uri: REDIRECT, response_type: "token", code_challenge: "a".repeat(43), code_challenge_method: "S256" },
      { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: "https://other.example/api" },
    ]) {
      const a = await h.api("POST", "/api/oauth/approve", { ...q, grant: grantOf("read") });
      expect(a.status).toBe(400);
      expect(new URL(a.data.redirect).origin).toBe("https://app.example");
      expect(new URL(a.data.redirect).searchParams.get("code")).toBeNull();
    }
    expect(stored().codes).toEqual([]);
  });

  it("an approval that grants nothing is refused", async () => {
    const clientId = await register();
    const q = { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" };
    for (const grant of [grantOf("none"), grantOf("read", {}, []), undefined, "full"]) {
      expect((await h.api("POST", "/api/oauth/approve", { ...q, grant })).status).toBe(400);
    }
  });
});

describe("tokens", () => {
  it("a code buys tokens once; only hashes are stored; the tokens carry the grant that was approved", async () => {
    const c = await connect(grantOf("none", { tasks: "write" }), "Claude");
    expect(c.tok).toMatchObject({ token_type: "Bearer", scope: "portol" });
    expect(c.tok.expires_in).toBeGreaterThan(0);
    const raw = h.db.preferences![MCP_CONNECTIONS_PREF];
    expect(raw).not.toContain(c.access);
    expect(raw).not.toContain(c.refresh);
    const conn = stored().connections[0];
    expect(conn).toMatchObject({ kind: "oauth", name: "Claude", redirectHost: "app.example" });
    expect(conn.access![0].hash).toBe(hashMcpToken(c.access));
    expect(conn.grant.categories).toMatchObject({ tasks: "write", finance: "none" });
    expect(stored().codes).toEqual([]);
    expect(activity().some((r: any) => r.action === "mcp.connection" && r.details.tool === "connected")).toBe(true);
  });

  it("refuses a wrong verifier, another client, another redirect, an expired or unknown code — and each failure spends the code", async () => {
    const clientId = await register();
    const other = await register("Other", ["https://other.example/cb"]);
    const attempt = async (over: Record<string, string>) => {
      const a = await approve(clientId, grantOf("read"));
      const bad = await formPost("/api/oauth/token", { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId, redirect_uri: REDIRECT, ...over });
      expect(bad.status, JSON.stringify(over)).toBe(400);
      expect(bad.data.error).toMatch(/invalid_grant|invalid_request/);
      const again = await formPost("/api/oauth/token", { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId, redirect_uri: REDIRECT });
      return again.status;
    };
    expect(await attempt({ code_verifier: randomBytes(40).toString("base64url") })).toBe(400);
    expect(await attempt({ client_id: other })).toBe(400);
    expect(await attempt({ redirect_uri: "https://app.example/other" })).toBe(400);
    expect((await formPost("/api/oauth/token", { grant_type: "authorization_code", code: "portol_code_bm9wZQ." + "x".repeat(43), code_verifier: "v".repeat(43), client_id: clientId, redirect_uri: REDIRECT })).status).toBe(400);
    expect((await formPost("/api/oauth/token", { grant_type: "password", username: "a", password: "b" })).data.error).toBe("unsupported_grant_type");
    expect(stored().connections).toEqual([]);
  });

  it("a code presented a second time is refused AND closes the connection it made", async () => {
    const clientId = await register();
    const a = await approve(clientId, grantOf("read"));
    const body = { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: clientId, redirect_uri: REDIRECT };
    const first = await formPost("/api/oauth/token", body);
    expect(first.status).toBe(200);
    expect((await mcp(first.data.access_token, "tools/list")).status).toBe(200);
    expect((await formPost("/api/oauth/token", body)).status).toBe(400);
    expect(stored().connections).toEqual([]);
    clearMcpAuthCache();
    expect((await mcp(first.data.access_token, "tools/list")).status).toBe(401);
  });

  it("a refresh rotates both tokens; the old access token works until it expires; a refresh token is not an access token", async () => {
    const c = await connect(grantOf("read"));
    expect((await mcp(c.refresh, "tools/list")).status).toBe(401);
    const r = await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });
    expect(r.status).toBe(200);
    expect(r.data.access_token).not.toBe(c.access);
    expect(r.data.refresh_token).not.toBe(c.refresh);
    expect((await mcp(r.data.access_token, "tools/list")).status).toBe(200);
    expect((await mcp(c.access, "tools/list")).status).toBe(200);
    expect(stored().connections).toHaveLength(1);
    expect((await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: r.data.refresh_token, client_id: "pc_other" })).status).toBe(400);
  });

  it("a refresh token replaced long ago, used again, closes the connection (two holders)", async () => {
    const c = await connect(grantOf("read"));
    const r1 = await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh });
    expect(r1.status).toBe(200);
    // Within the grace a client that lost the answer may ask again.
    const lost = await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh });
    expect(lost.status).toBe(200);
    // Past the grace: age the stored grace and present the old token again.
    const row = stored();
    row.connections[0].prevRefreshUntil = new Date(Date.now() - 1000).toISOString();
    h.db.preferences![MCP_CONNECTIONS_PREF] = JSON.stringify({ v: 1, connections: row.connections, codes: [] });
    const reuse = await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh });
    expect(reuse.status).toBe(400);
    expect(stored().connections).toEqual([]);
  });

  it("an app can revoke itself; an unknown token is not an error", async () => {
    const c = await connect(grantOf("read"));
    expect((await formPost("/api/oauth/revoke", { token: "garbage" })).status).toBe(200);
    expect(stored().connections).toHaveLength(1);
    expect((await formPost("/api/oauth/revoke", { token: c.refresh })).status).toBe(200);
    expect(stored().connections).toEqual([]);
    clearMcpAuthCache();
    expect((await mcp(c.access, "tools/list")).status).toBe(401);
  });

  it("the token endpoint never moves anyone's caches or data version", async () => {
    const c = await connect(grantOf("read"));
    const before = h.db.bumpDataVersionCalls;
    await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh });
    await formPost("/api/oauth/token", { grant_type: "authorization_code", code: "x", code_verifier: "y" });
    await formPost("/api/oauth/revoke", { token: "x" });
    expect(h.db.bumpDataVersionCalls).toBe(before);
  });

  it("a failed read of the connections row is 'temporarily unavailable' / 503 — never 'no such key', and nothing is overwritten", async () => {
    const c = await connect(grantOf("read"));
    const before = h.db.preferences![MCP_CONNECTIONS_PREF];
    h.db.failPreferenceReads = true;
    clearMcpAuthCache();
    expect((await mcp(c.access, "tools/list")).status).toBe(503);
    expect((await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh })).status).toBe(503);
    expect((await h.api("GET", "/api/connected-apps")).status).toBe(500);
    expect((await h.api("POST", "/api/connected-apps/keys", { name: "k", grant: grantOf("read") })).status).toBe(500);
    h.db.failPreferenceReads = false;
    expect(h.db.preferences![MCP_CONNECTIONS_PREF]).toBe(before);
    expect((await mcp(c.access, "tools/list")).status).toBe(200);
  });
});

describe("credentials are accepted only in the Authorization header", () => {
  it("never in the address path or the query string, and such a request is not even looked up", async () => {
    const c = await connect(grantOf("full"));
    expect((await mcp(null, "tools/list", undefined, { path: `/api/mcp?access_token=${encodeURIComponent(c.access)}` })).status).toBe(401);
    expect((await mcp(null, "tools/list", undefined, { path: `/api/mcp?key=${encodeURIComponent(c.access)}` })).status).toBe(401);
    // Even WITH a valid header, a credential in the address is refused: it tells the person to revoke it.
    const both = await mcp(c.access, "tools/list", undefined, { path: `/api/mcp?token=${encodeURIComponent(c.access)}` });
    expect(both.status).toBe(401);
    expect(both.data.error.message).toMatch(/never in the address/);
    // There is no /api/mcp/<anything> route.
    const inPath = await fetch(`${h.base}/api/mcp/${encodeURIComponent(c.access)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(inPath.status).toBe(404);
  });

  it("wrong keys for one account do not lock out another account's valid key from the same address", async () => {
    const c = await connect(grantOf("read"));
    const strangers = "portol_key_c3RyYW5nZXI." + "x".repeat(43);
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await mcp(strangers, "tools/list")).status;
    expect(last).toBe(429);
    clearMcpAuthCache();
    expect((await mcp(c.access, "tools/list")).status).toBe(200);
  });

  it("an error never repeats the credential it was sent", async () => {
    const fake = "portol_at_bm9wZQ." + "S".repeat(43);
    const r = await mcp(fake, "tools/list");
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.data)).not.toContain("SSSS");
  });
});

describe("/api/mcp held to the grant", () => {
  it("a read-only connection lists read tools, and its write is refused before anything runs", async () => {
    const c = await connect(grantOf("read"));
    const names = (await mcp(c.access, "tools/list")).data.result.tools.map((t: any) => t.name);
    expect(names).toContain("portol_search");
    expect(names).not.toContain("portol_create_task");
    const before = h.db.bumpDataVersionCalls;
    const r = await tool(c.access, "portol_create_task", { title: "No" });
    expect(r.data.result.isError).toBe(true);
    expect(toolJson(r).code).toBe("ACTION_NOT_ALLOWED");
    expect(h.db.tasks).toEqual([]);
    expect(h.db.bumpDataVersionCalls).toBe(before);
  });

  it("a category that was not granted is refused — directly and through portol_run_tool — and a granted one works", async () => {
    const c = await connect(grantOf("none", { tasks: "write" }));
    expect(toolJson(await tool(c.access, "portol_create_expense", { description: "x", amount: 1 })).code).toBe("CATEGORY_NOT_ALLOWED");
    expect(toolJson(await tool(c.access, "portol_run_tool", { name: "portol_query_expenses", arguments: {} })).code).toBe("CATEGORY_NOT_ALLOWED");
    expect(toolJson(await tool(c.access, "portol_read_journal", {})).code).toBe("CATEGORY_NOT_ALLOWED");
    expect(toolJson(await tool(c.access, "portol_recall_memory", { query: "x" })).code).toBe("CATEGORY_NOT_ALLOWED");
    expect(h.db.expenses).toEqual([]);
    const ok = await tool(c.access, "portol_create_task", { title: "Granted" });
    expect(ok.data.result.isError).toBe(false);
    expect(h.db.tasks.map((t: any) => t.title)).toEqual(["Granted"]);
    expect(toolJson(await tool(c.access, "portol_delete_task", { title: "Granted" })).code).toBe("ACTION_NOT_ALLOWED");
    expect(h.db.tasks).toHaveLength(1);
  });

  it("changing a connection's permissions in Settings changes what its next call may do; revoking ends it", async () => {
    const c = await connect(grantOf("none", { tasks: "read" }));
    const id = stored().connections[0].id;
    expect(toolJson(await tool(c.access, "portol_create_task", { title: "Later" })).code).toBe("ACTION_NOT_ALLOWED");
    const patched = await h.api("PATCH", `/api/connected-apps/${id}`, { grant: grantOf("none", { tasks: "write" }) });
    expect(patched.status).toBe(200);
    expect((await tool(c.access, "portol_create_task", { title: "Later" })).data.result.isError).toBe(false);
    expect((await h.api("PATCH", `/api/connected-apps/${id}`, { grant: grantOf("none") })).status).toBe(400);
    expect((await h.api("DELETE", `/api/connected-apps/${id}`)).status).toBe(200);
    expect((await mcp(c.access, "tools/list")).status).toBe(401);
    expect((await formPost("/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh })).status).toBe(400);
    expect((await h.api("DELETE", `/api/connected-apps/${id}`)).status).toBe(404);
  });

  it("a personal API key is shown once, listed without its secret, and works like a connection", async () => {
    const made = await h.api("POST", "/api/connected-apps/keys", { name: "  Script\nkey ", grant: grantOf("none", { tasks: "full" }) });
    expect(made.status).toBe(201);
    const token: string = made.data.token;
    expect(token).toMatch(/^portol_key_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{32,}$/);
    expect(made.data.connection).toMatchObject({ kind: "key", name: "Script key" });
    expect(h.db.preferences![MCP_CONNECTIONS_PREF]).not.toContain(token);
    const list = await h.api("GET", "/api/connected-apps");
    expect(list.data.connections).toHaveLength(1);
    expect(JSON.stringify(list.data)).not.toContain(token);
    expect(JSON.stringify(list.data)).not.toContain(hashMcpToken(token));
    expect(list.data.serverUrl).toBe(`${h.base}/api/mcp`);
    expect((await tool(token, "portol_create_task", { title: "By key" })).data.result.isError).toBe(false);
    expect((await h.api("POST", "/api/connected-apps/keys", { name: "x", grant: grantOf("none") })).status).toBe(400);
    expect((await h.api("POST", "/api/connected-apps/keys", { name: "x" })).status).toBe(400);
  });

  it("the generic preferences route neither reads nor writes the connections row", async () => {
    await connect(grantOf("read"));
    expect((await h.api("GET", `/api/preferences/${MCP_CONNECTIONS_PREF}`)).status).toBe(404);
    expect((await h.api("PUT", `/api/preferences/${MCP_CONNECTIONS_PREF}`, { value: "{}" })).status).toBe(400);
    expect(stored().connections).toHaveLength(1);
  });

  it("an account holds at most 20 connections", async () => {
    for (let i = 0; i < 20; i++) expect((await h.api("POST", "/api/connected-apps/keys", { name: `k${i}`, grant: grantOf("read") })).status).toBe(201);
    expect((await h.api("POST", "/api/connected-apps/keys", { name: "k21", grant: grantOf("read") })).status).toBe(400);
    const clientId = await register();
    const q = { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" };
    expect((await h.api("POST", "/api/oauth/approve", { ...q, grant: grantOf("read") })).status).toBe(400);
  });
});

describe("retries write nothing twice", () => {
  it("the same JSON-RPC request in the same session is answered from the first run", async () => {
    const c = await connect(grantOf("write"));
    const init = await mcp(c.access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    const first = await tool(c.access, "portol_create_expense", { description: "Coffee", amount: 4.5, category: "food" }, { session, id: 41 });
    expect(first.data.result.isError).toBe(false);
    const retry = await tool(c.access, "portol_create_expense", { description: "Coffee", amount: 4.5, category: "food" }, { session, id: 41 });
    expect(retry.data.result.isError).toBe(false);
    expect(toolJson(retry)).toMatchObject({ replayed: true, success: true });
    expect(h.db.expenses).toHaveLength(1);
    // The next request (a new id) for an identical expense is a real second expense (I14).
    const second = await tool(c.access, "portol_create_expense", { description: "Coffee", amount: 4.5, category: "food" }, { session, id: 42 });
    expect(toolJson(second).replayed).toBeUndefined();
    expect(h.db.expenses).toHaveLength(2);
    // Another session reusing id 41 is another request.
    const other = (await mcp(c.access, "initialize", { protocolVersion: "2025-06-18" })).headers.get("mcp-session-id")!;
    expect(other).not.toBe(session);
    await tool(c.access, "portol_create_expense", { description: "Coffee", amount: 4.5, category: "food" }, { session: other, id: 41 });
    expect(h.db.expenses).toHaveLength(3);
  });

  it("an idempotency_key names the request across sessions and connections of the same app; it is never stored on the record", async () => {
    const c = await connect(grantOf("write"));
    const args = { description: "Lunch", amount: 12, category: "food", idempotency_key: "lunch-2026-11-30" };
    expect((await tool(c.access, "portol_create_expense", args)).data.result.isError).toBe(false);
    expect(toolJson(await tool(c.access, "portol_create_expense", args)).replayed).toBe(true);
    expect(toolJson(await tool(c.access, "portol_run_tool", { name: "portol_create_expense", arguments: args })).replayed).toBe(true);
    expect(h.db.expenses).toHaveLength(1);
    expect(JSON.stringify(h.db.expenses[0])).not.toContain("lunch-2026-11-30");
    // The same key with different arguments is a different request.
    await tool(c.access, "portol_create_expense", { ...args, amount: 13 });
    expect(h.db.expenses).toHaveLength(2);
    // Another connection using the same key is not this request.
    const d = await connect(grantOf("write"), "Other app");
    await tool(d.access, "portol_create_expense", args);
    expect(h.db.expenses).toHaveLength(3);
  });

  it("two copies of one request arriving together write once", async () => {
    const c = await connect(grantOf("write"));
    const args = { description: "Parking", amount: 8, category: "transport", idempotency_key: "parking-1" };
    const both = await Promise.all([tool(c.access, "portol_create_expense", args), tool(c.access, "portol_create_expense", args), tool(c.access, "portol_create_expense", args)]);
    expect(both.every((r) => r.data.result.isError === false)).toBe(true);
    expect(both.filter((r) => toolJson(r).replayed === true)).toHaveLength(2);
    expect(h.db.expenses).toHaveLength(1);
  });

  it("without a session or a key nothing is assumed: two requests are two writes", async () => {
    const c = await connect(grantOf("write"));
    await tool(c.access, "portol_create_expense", { description: "Tea", amount: 3, category: "food" }, { id: 5 });
    await tool(c.access, "portol_create_expense", { description: "Tea", amount: 3, category: "food" }, { id: 5 });
    expect(h.db.expenses).toHaveLength(2);
  });

  it("an idempotency_key that cannot be used is an error, never dropped (a silent drop wrote twice)", async () => {
    const c = await connect(grantOf("write"));
    for (const key of ["my key 1", "k".repeat(121), "clé-é", 42, ""]) {
      const r = await tool(c.access, "portol_create_expense", { description: "Bad key", amount: 3, category: "food", idempotency_key: key });
      expect(r.data.result.isError, String(key)).toBe(true);
      expect(toolJson(r).code).toBe("INVALID_IDEMPOTENCY_KEY");
    }
    expect(h.db.expenses).toEqual([]);
    // On a read it is simply not needed.
    expect((await tool(c.access, "portol_query_expenses", { idempotency_key: "my key 1" })).data.result.isError).toBe(false);
  });

  it("a failed write is not remembered: the retry runs", async () => {
    const c = await connect(grantOf("write"));
    const bad = await tool(c.access, "portol_create_expense", { description: "", amount: -5, idempotency_key: "bad-1" });
    expect(bad.data.result.isError).toBe(true);
    expect(h.db.expenses).toHaveLength(0);
    const again = await tool(c.access, "portol_create_expense", { description: "", amount: -5, idempotency_key: "bad-1" });
    expect(toolJson(again).replayed).toBeUndefined();
  });
});

describe("the activity log", () => {
  it("records what was read, created, deleted, refused and repeated — per connection — and carries no credential", async () => {
    const c = await connect(grantOf("none", { tasks: "full" }), "Claude");
    const id = stored().connections[0].id;
    await tool(c.access, "portol_query_tasks", {});
    await tool(c.access, "portol_create_task", { title: "Logged task", idempotency_key: "log-1" });
    await tool(c.access, "portol_create_task", { title: "Logged task", idempotency_key: "log-1" });
    await tool(c.access, "portol_create_expense", { description: "x", amount: 1 });
    await tool(c.access, "portol_delete_task", { title: "Logged task" });
    const other = await h.api("POST", "/api/connected-apps/keys", { name: "Other", grant: grantOf("read") });
    await tool(other.data.token, "portol_query_tasks", {});

    const log = await h.api("GET", `/api/connected-apps/activity?connection=${id}&limit=50`);
    expect(log.status).toBe(200);
    const rows: any[] = log.data.entries;
    const has = (kind: string, status: string, t: string) => rows.some((e) => e.kind === kind && e.status === status && e.tool === t);
    expect(has("read", "ok", "portol_query_tasks")).toBe(true);
    expect(has("create", "ok", "portol_create_task")).toBe(true);
    expect(has("create", "replayed", "portol_create_task")).toBe(true);
    expect(has("create", "denied", "portol_create_expense")).toBe(true);
    expect(has("delete", "ok", "portol_delete_task")).toBe(true);
    expect(has("connection", "ok", "connected")).toBe(true);
    expect(rows.every((e) => e.connectionId === id && e.connectionName === "Claude")).toBe(true);
    const created = rows.find((e) => e.kind === "create" && e.status === "ok");
    expect(created.recordName).toBe("Logged task");
    expect(created.summary).toContain("Logged task");
    expect(created.args.title).toBe("Logged task");
    expect(JSON.stringify(log.data)).not.toContain(c.access);
    expect(JSON.stringify(h.db.auditLog)).not.toContain(c.access);
    const all = await h.api("GET", "/api/connected-apps/activity?limit=100");
    expect(all.data.entries.some((e: any) => e.connectionName === "Other")).toBe(true);
    expect(all.data.entries.some((e: any) => e.tool === "key_created")).toBe(true);
  });

  it("a create answered with a record that already existed is logged as nothing new, and leaves nothing to undo", async () => {
    const c = await connect(grantOf("none", { tasks: "full" }), "Claude");
    await tool(c.access, "portol_create_task", { title: "Renew the passport today" });
    const ledger = (h.db.aiActions || []).length;
    const again = await tool(c.access, "portol_create_task", { title: "Renew the passport today" });
    expect(again.data.result.isError).toBe(false);
    if (toolJson(again).deduped === true) {
      expect(h.db.tasks).toHaveLength(1);
      expect((h.db.aiActions || []).length).toBe(ledger);
      const last = activity()[activity().length - 1];
      expect(last.action).toBe("mcp.read");
      expect(last.details.reason).toMatch(/already existed/);
    } else {
      // The double of this storage layer has no duplicate guard for tasks: two rows, both logged as created.
      expect(h.db.tasks).toHaveLength(2);
    }
  });

  it("also records a tool search and a call to a tool that does not exist or is not offered", async () => {
    const c = await connect(grantOf("read"), "Claude");
    await tool(c.access, "portol_find_tools", { query: "budget" });
    await tool(c.access, "portol_save_memory", { content: "x" });
    await tool(c.access, "portol_run_tool", { name: "navigate", arguments: { page: "dashboard" } });
    const tools = activity().map((r: any) => `${r.details.tool}:${r.details.status}`);
    expect(tools).toContain("portol_find_tools:ok");
    expect(tools).toContain("portol_save_memory:denied");
    expect(tools).toContain("portol_navigate:denied");
  });

  it("pages, newest first", async () => {
    const made = await h.api("POST", "/api/connected-apps/keys", { name: "Pager", grant: grantOf("read") });
    for (let i = 0; i < 7; i++) await tool(made.data.token, "portol_query_tasks", {});
    const first = await h.api("GET", "/api/connected-apps/activity?limit=5");
    expect(first.data.entries).toHaveLength(5);
    expect(first.data.nextBefore).toBeTruthy();
    const next = await h.api("GET", `/api/connected-apps/activity?limit=5&before=${encodeURIComponent(first.data.nextBefore)}`);
    expect(next.data.entries.length).toBe(3);
    expect(next.data.nextBefore).toBeNull();
    const ids = [...first.data.entries, ...next.data.entries].map((e: any) => e.id);
    expect(new Set(ids).size).toBe(8);
  });

  it("a browser cannot add an entry to it", async () => {
    const r = await h.api("POST", "/api/audit-log", { action: "mcp.read", entity_type: "tasks", source: "mcp", details: { connectionId: "c", tool: "forged" } });
    expect(r.status).toBeLessThan(600);
    expect(activity().some((row: any) => row.details?.tool === "forged")).toBe(false);
  });

  it("a read or a refused call moves no data version; a write does", async () => {
    const c = await connect(grantOf("none", { tasks: "write" }));
    // (Approving the connection was the app's own write and moved it once.)
    const before = h.db.bumpDataVersionCalls;
    await tool(c.access, "portol_query_tasks", {});
    await tool(c.access, "portol_create_expense", { description: "x", amount: 1 });
    await mcp(c.access, "tools/list");
    expect(h.db.bumpDataVersionCalls).toBe(before);
    await tool(c.access, "portol_create_task", { title: "Mover" });
    expect(h.db.bumpDataVersionCalls).toBeGreaterThan(before);
  });
});
