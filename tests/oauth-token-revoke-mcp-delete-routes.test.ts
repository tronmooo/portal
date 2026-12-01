// The three outside-app doors no test named by route (docs/WORKFLOW_MATRIX.md,
// 2026-12-01): POST /api/oauth/token, POST /api/oauth/revoke and
// DELETE /api/mcp — driven through the REAL routes (tests/helpers/route-harness).
//
// What must hold (M2, M3, M7):
//   · the token endpoint answers RFC 6749 §5.1 on success (Bearer, expires_in,
//     no-store) and §5.2 on failure (400 + `error` from the RFC's list +
//     `error_description`, never the credential it was sent); a request with
//     no grant_type is `invalid_request` (a missing parameter), a grant type it
//     does not offer is `unsupported_grant_type`
//   · revoking (RFC 7009) closes the WHOLE connection on this instance at once,
//     by either of its tokens: the access token is refused without waiting for
//     the auth cache, the refresh token buys nothing, Connected apps no longer
//     lists it and the activity log says it disconnected itself; an unknown
//     token is not an error, a request naming no token is `invalid_request`
//   · DELETE /api/mcp is 405 (a stateless server has no session to end), says
//     what it allows, and ends nothing: the connection works after it
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createHash, randomBytes } from "crypto";
import { startHarness, type Harness } from "./helpers/route-harness";
import { ACCESS_TOKEN_TTL_S, MCP_CONNECTIONS_PREF, encodeOAuthClient, parseConnectionsRow } from "../shared/mcp-connections";
import { clearMcpAuthCache } from "../server/mcp-connections";
import { resetMcpBadCredentialCounts } from "../server/mcp-routes";

let h: Harness;
beforeEach(async () => { clearMcpAuthCache(); resetMcpBadCredentialCounts(); h = await startHarness(); });
afterEach(async () => { await h.close(); });

const REDIRECT = "https://app.example/callback";
const READ_ALL = {
  categories: { tasks: "read", calendar: "read", finance: "read", assets: "read", trackers: "read", journal: "read", documents: "read", people: "read" },
  profiles: "all",
};
const RFC6749_ERRORS = ["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope"];

/** A form post, as RFC 6749 §4.1.3 / RFC 7009 §2.1 send it. */
async function form(method: "POST", path: string, body: Record<string, string>) {
  const r = await fetch(`${h.base}${path}`, { method, headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null, headers: r.headers, text };
}
let rpcId = 0;
async function mcp(token: string, method: string) {
  const r = await fetch(`${h.base}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method }),
  });
  return r.status;
}
const stored = () => parseConnectionsRow(h.db.preferences?.[MCP_CONNECTIONS_PREF]);

async function approved(name = "Test App") {
  const clientId = encodeOAuthClient({ name, redirectUris: [REDIRECT] })!;
  const verifier = randomBytes(40).toString("base64url");
  const r = await h.api("POST", "/api/oauth/approve", {
    client_id: clientId, redirect_uri: REDIRECT, response_type: "code", state: "s",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", grant: READ_ALL,
  });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return { clientId, verifier, code: new URL(r.data.redirect).searchParams.get("code")! };
}
async function connect(name = "Test App") {
  const a = await approved(name);
  const tok = await form("POST", "/api/oauth/token", { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: a.clientId, redirect_uri: REDIRECT });
  expect(tok.status, tok.text).toBe(200);
  return { clientId: a.clientId, access: tok.data.access_token as string, refresh: tok.data.refresh_token as string };
}

describe("POST /api/oauth/token", () => {
  it("a good code is answered as RFC 6749 §5.1 says: Bearer, its lifetime, a refresh token, and never cached", async () => {
    const a = await approved();
    const r = await form("POST", "/api/oauth/token", { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: a.clientId, redirect_uri: REDIRECT });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("pragma")).toBe("no-cache");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.data).toMatchObject({ token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, scope: "portol" });
    expect(r.data.access_token).toMatch(/^portol_at_/);
    expect(r.data.refresh_token).toMatch(/^portol_rt_/);
    expect(await mcp(r.data.access_token, "tools/list")).toBe(200);
  });

  it("every failure is 400 with an RFC 6749 §5.2 error and a description, never cached, never echoing what it was sent", async () => {
    const a = await approved();
    const cases: Array<{ body: Record<string, string>; error: string }> = [
      // a required parameter missing → invalid_request
      { body: {}, error: "invalid_request" },
      { body: { code: a.code, code_verifier: a.verifier, client_id: a.clientId } , error: "invalid_request" },
      { body: { grant_type: "authorization_code", code: a.code, client_id: a.clientId, redirect_uri: REDIRECT }, error: "invalid_request" },
      // a grant type this server does not offer
      { body: { grant_type: "client_credentials", client_id: a.clientId }, error: "unsupported_grant_type" },
      { body: { grant_type: "password", username: "a", password: "secret-password-1" }, error: "unsupported_grant_type" },
      // a code or refresh token that is not one
      { body: { grant_type: "authorization_code", code: "not-a-code", code_verifier: a.verifier, client_id: a.clientId, redirect_uri: REDIRECT }, error: "invalid_grant" },
      { body: { grant_type: "refresh_token", refresh_token: "portol_rt_bm9wZQ.not-a-real-refresh-token-not-a-real-refresh" }, error: "invalid_grant" },
      { body: { grant_type: "refresh_token" }, error: "invalid_grant" },
    ];
    for (const c of cases) {
      const r = await form("POST", "/api/oauth/token", c.body);
      expect(r.status, JSON.stringify(c.body)).toBe(400);
      expect(RFC6749_ERRORS).toContain(r.data.error);
      expect(r.data.error, JSON.stringify(c.body)).toBe(c.error);
      expect(typeof r.data.error_description).toBe("string");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.text).not.toContain("secret-password-1");
      expect(r.text).not.toContain("not-a-real-refresh-token");
      expect(r.data.access_token).toBeUndefined();
    }
    // None of those made a connection.
    expect(stored().connections).toEqual([]);
  });

  it("a refresh answers a new pair in the same shape, and moves no data version", async () => {
    const c = await connect();
    const before = h.db.bumpDataVersionCalls;
    const r = await form("POST", "/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.data).toMatchObject({ token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S });
    expect(r.data.refresh_token).not.toBe(c.refresh);
    expect(h.db.bumpDataVersionCalls).toBe(before);
  });
});

describe("POST /api/oauth/revoke", () => {
  it("revoking the ACCESS token closes the whole connection at once: no cache wait, the refresh token buys nothing, Connected apps drops it, the log says so", async () => {
    const c = await connect("Revoking App");
    expect(await mcp(c.access, "tools/list")).toBe(200); // now cached on this instance
    const r = await form("POST", "/api/oauth/revoke", { token: c.access, token_type_hint: "access_token" });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(stored().connections).toEqual([]);
    // No clearMcpAuthCache(): the revoke itself must forget the cached credential.
    expect(await mcp(c.access, "tools/list")).toBe(401);
    const refresh = await form("POST", "/api/oauth/token", { grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });
    expect(refresh.status).toBe(400);
    expect(refresh.data.error).toBe("invalid_grant");
    const apps = await h.api("GET", "/api/connected-apps");
    expect(apps.status).toBe(200);
    expect(JSON.stringify(apps.data)).not.toContain("Revoking App");
    const log = (h.db.auditLog || []).filter((e: any) => e.source === "mcp" && e.details?.tool === "revoked");
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log[0])).not.toContain(c.access);
  });

  it("revoking the REFRESH token closes it the same way, and a second revoke of the same token is still 200", async () => {
    const c = await connect();
    expect(await mcp(c.access, "tools/list")).toBe(200);
    expect((await form("POST", "/api/oauth/revoke", { token: c.refresh })).status).toBe(200);
    expect(await mcp(c.access, "tools/list")).toBe(401);
    const again = await form("POST", "/api/oauth/revoke", { token: c.refresh });
    expect(again.status).toBe(200);
    expect(again.data).toEqual({});
  });

  it("only the connection the token belongs to is closed", async () => {
    const one = await connect("One");
    const two = await connect("Two");
    expect((await form("POST", "/api/oauth/revoke", { token: one.access })).status).toBe(200);
    expect(stored().connections.map((c) => c.name)).toEqual(["Two"]);
    expect(await mcp(two.access, "tools/list")).toBe(200);
  });

  it("an unknown token is not an error (RFC 7009 §2.2) and changes nothing; a request naming no token is invalid_request", async () => {
    const c = await connect();
    for (const token of ["garbage", "portol_at_bm9wZQ.not-a-real-access-token-not-a-real-access-tok", "portol_key_bm9wZQ.x"]) {
      const r = await form("POST", "/api/oauth/revoke", { token });
      expect(r.status, token).toBe(200);
    }
    const none = await form("POST", "/api/oauth/revoke", {});
    expect(none.status).toBe(400);
    expect(none.data.error).toBe("invalid_request");
    expect(stored().connections).toHaveLength(1);
    expect(await mcp(c.access, "tools/list")).toBe(200);
  });

  it("a failed read of the connections row is 503 and revokes nothing (a failure is never 'revoked')", async () => {
    const c = await connect();
    const before = h.db.preferences![MCP_CONNECTIONS_PREF];
    h.db.failPreferenceReads = true;
    const r = await form("POST", "/api/oauth/revoke", { token: c.refresh });
    expect(r.status).toBe(503);
    expect(r.data.error).toBe("temporarily_unavailable");
    h.db.failPreferenceReads = false;
    expect(h.db.preferences![MCP_CONNECTIONS_PREF]).toBe(before);
    expect(stored().connections).toHaveLength(1);
  });
});

describe("DELETE /api/mcp", () => {
  it("is 405 with what is allowed — a stateless server has no session to end — and ends nothing", async () => {
    const c = await connect();
    const init = await fetch(`${h.base}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.access}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
    });
    const session = init.headers.get("mcp-session-id") || "";
    expect(session).not.toBe("");
    // Taken after initialize (which stamps the connection's last-used time).
    const before = { row: h.db.preferences![MCP_CONNECTIONS_PREF], bumps: h.db.bumpDataVersionCalls };
    for (const headers of [
      { Authorization: `Bearer ${c.access}`, "Mcp-Session-Id": session },
      {} as Record<string, string>,
    ]) {
      const r = await fetch(`${h.base}/api/mcp`, { method: "DELETE", headers });
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST, OPTIONS");
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      const body = await r.json();
      expect(body.jsonrpc).toBe("2.0");
      expect(body.error.code).toBe(-32000);
      expect(body.error.message).toMatch(/POST only/);
    }
    // The connection, its stored row and every data version are as they were.
    expect(h.db.preferences![MCP_CONNECTIONS_PREF]).toBe(before.row);
    expect(h.db.bumpDataVersionCalls).toBe(before.bumps);
    expect(await mcp(c.access, "tools/list")).toBe(200);
  });
});
