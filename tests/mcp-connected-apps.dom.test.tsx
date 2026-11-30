// @vitest-environment jsdom
//
// Settings → Connected apps, and the Connect to Portol screen
// (client/src/components/settings/ConnectedAppsCard.tsx, GrantEditor.tsx,
// client/src/pages/oauth-authorize.tsx).
//  - Opening either only READS (Rule 3).
//  - Loading, failed and empty are three things (Rule 7).
//  - A key is made with the permissions picked, shown once, never listed.
//  - Each connection shows its permissions, dates, request history; a
//    permission change is a draft until Save; Revoke takes two taps (Rule 8).
//  - The Connect screen names the app and where access goes, defaults to
//    read only, grants exactly what was picked on Allow, nothing on Cancel.
import React from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { uniformGrant, sanitizeGrant } from "../shared/mcp-permissions";

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
let connections: any[] = [];
let listFails = false;
let activityFails = false;
let infoFails: string | null = null;
let approveFails = false;
const TOKEN = "portol_key_dGVzdA.SECRETSECRETSECRETSECRETSECRETSECRET12";
const entry = (over: any) => ({ id: `a${Math.random()}`, at: "2026-11-30T10:00:00Z", kind: "read", status: "ok", connectionId: "c1", connectionName: "Claude", tool: "portol_query_tasks", categories: ["tasks"], summary: "Read: query tasks", ...over });
let activity: any[] = [];

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { email: "me@example.com" } }) }));
vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
    calls.push({ method, url, body });
    let data: any = {};
    if (method === "GET" && url === "/api/connected-apps") {
      if (listFails) throw new Error("500: boom");
      data = { connections, max: 20, serverUrl: "https://portol.me/api/mcp" };
    } else if (method === "GET" && url.startsWith("/api/connected-apps/activity")) {
      if (activityFails) throw new Error("500: boom");
      const conn = new URL(url, "http://x").searchParams.get("connection");
      data = { entries: activity.filter((e) => !conn || e.connectionId === conn), nextBefore: null };
    } else if (method === "POST" && url === "/api/connected-apps/keys") {
      const connection = { id: `k${connections.length + 1}`, kind: "key", name: body.name, grant: sanitizeGrant(body.grant), hint: "ET12", createdAt: "2026-11-30T10:00:00Z", lastUsedAt: null };
      connections = [...connections, connection];
      data = { connection, token: TOKEN, connections, max: 20 };
    } else if (method === "PATCH") {
      connections = connections.map((c) => (`/api/connected-apps/${c.id}` === url ? { ...c, grant: sanitizeGrant(body.grant) } : c));
      data = { connection: connections.find((c) => `/api/connected-apps/${c.id}` === url), connections, max: 20 };
    } else if (method === "DELETE") {
      connections = connections.filter((c) => `/api/connected-apps/${c.id}` !== url);
      data = { connections, max: 20 };
    } else if (method === "GET" && url === "/api/profiles") {
      data = [{ id: "p-me", name: "Me", type: "self" }, { id: "p-kid", name: "Robin", type: "person" }, { id: "p-car", name: "Honda", type: "vehicle" }];
    } else if (method === "GET" && url.startsWith("/api/oauth/authorize-info")) {
      if (infoFails) throw new Error(`400: ${infoFails}`);
      data = { client: { name: "Claude", returnsTo: "claude.ai", returnsToKind: "web" }, deny: "https://claude.ai/cb?error=access_denied&state=s" };
    } else if (method === "POST" && url === "/api/oauth/approve") {
      if (approveFails) throw new Error("500: boom");
      data = { redirect: "https://claude.ai/cb?code=portol_code_x&state=s" };
    }
    return { ok: true, json: async () => data };
  }),
}));

import { ConnectedAppsCard, mcpServerUrl } from "../client/src/components/settings/ConnectedAppsCard";
import OAuthAuthorizePage from "../client/src/pages/oauth-authorize";

function mount(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}
const writes = () => calls.filter((c) => c.method !== "GET");
const oauthConn = (over: any = {}) => ({ id: "c1", kind: "oauth", name: "Claude", grant: sanitizeGrant({ categories: { tasks: "write", finance: "read" }, profiles: "all" }), redirectHost: "claude.ai", createdAt: "2026-11-01T10:00:00Z", lastUsedAt: "2026-11-29T09:00:00Z", ...over });

const assign = vi.fn();
beforeEach(() => {
  calls.length = 0; connections = []; activity = []; listFails = false; activityFails = false; infoFails = null; approveFails = false; assign.mockReset();
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, origin: "https://portol.me", search: "?client_id=pc_x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&response_type=code&code_challenge=abc&code_challenge_method=S256&state=s", pathname: "/oauth/authorize", assign } });
});
afterEach(cleanup);

describe("Connected apps", () => {
  it("the server address is a web address even inside the native shell", () => {
    expect(mcpServerUrl("https://portol.me")).toBe("https://portol.me/api/mcp");
    expect(mcpServerUrl("capacitor://localhost")).toBe("https://portol.me/api/mcp");
  });

  it("opening it only reads; nothing connected says no app can reach the account", async () => {
    mount(<ConnectedAppsCard />);
    expect(screen.getByTestId("connected-apps-loading").textContent).toBe("Loading…");
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("mcp-url").textContent).toBe("https://portol.me/api/mcp");
  });

  it("a failed list is an error with a retry, never 'nothing connected', and no key can be made blind", async () => {
    listFails = true;
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-apps-error")).toBeTruthy());
    expect(screen.queryByTestId("connected-apps-empty")).toBeNull();
    expect((screen.getByTestId("mcp-key-new") as HTMLButtonElement).disabled).toBe(true);
    listFails = false;
    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
  });

  it("makes a key with exactly the permissions picked (default read only), shows it once, lists it without the secret", async () => {
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
    fireEvent.click(screen.getByTestId("mcp-key-new"));
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("newkey-preset-read").getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByTestId("mcp-key-name"), { target: { value: "Script" } });
    fireEvent.change(screen.getByTestId("newkey-cat-tasks"), { target: { value: "full" } });
    fireEvent.change(screen.getByTestId("newkey-cat-journal"), { target: { value: "none" } });
    fireEvent.click(screen.getByTestId("mcp-key-create"));
    await waitFor(() => expect(screen.getByTestId("mcp-fresh-key")).toBeTruthy());
    const sent = writes()[0];
    expect(sent.url).toBe("/api/connected-apps/keys");
    expect(sent.body.name).toBe("Script");
    expect(sent.body.grant.categories).toMatchObject({ tasks: "full", journal: "none", finance: "read" });
    expect(sent.body.grant.profiles).toBe("all");
    expect(screen.getByTestId("mcp-token").textContent).toBe(TOKEN);
    // No address with the key inside is ever offered.
    expect(document.body.textContent).not.toContain(`/api/mcp/${TOKEN}`);
    const row = screen.getByTestId("connected-app-k1");
    expect(row.textContent).toContain("Script");
    expect(row.textContent).not.toContain(TOKEN);
    fireEvent.click(screen.getByTestId("mcp-fresh-done"));
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("a grant that allows nothing cannot be saved; limiting to profiles lists people, not things", async () => {
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
    fireEvent.click(screen.getByTestId("mcp-key-new"));
    fireEvent.click(screen.getByTestId("newkey-profiles-some"));
    await waitFor(() => expect(screen.getByTestId("newkey-profile-p-kid")).toBeTruthy());
    expect(screen.queryByTestId("newkey-profile-p-car")).toBeNull();
    // "Only some profiles" with none picked is nothing: Create is off.
    expect((screen.getByTestId("mcp-key-create") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("newkey-profile-p-kid"));
    expect((screen.getByTestId("mcp-key-create") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("mcp-key-create"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body.grant.profiles).toEqual(["p-kid"]);
  });

  it("a connection shows its name, permissions, connection date and last activity, and its request history", async () => {
    connections = [oauthConn()];
    activity = [entry({ kind: "create", tool: "portol_create_task", summary: "Created “Call the dentist” (create task)", args: { title: "Call the dentist" } }), entry({ kind: "delete", status: "denied", tool: "portol_delete_task", summary: "Refused: delete task — not allowed" }), entry({ connectionId: "other", summary: "Read: someone else" })];
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-app-c1")).toBeTruthy());
    const row = screen.getByTestId("connected-app-c1").textContent || "";
    expect(row).toContain("Claude");
    expect(row).toContain("Tasks: read & add · Finance: read");
    expect(row).toContain("via claude.ai");
    expect(row).toMatch(/connected Nov 1, 2026/);
    expect(row).toMatch(/last activity Nov 29, 2026/);
    fireEvent.click(screen.getByTestId("connected-app-history-c1"));
    await waitFor(() => expect(screen.getByTestId("mcp-activity-c1")).toBeTruthy());
    const log = screen.getByTestId("mcp-activity-c1").textContent || "";
    expect(log).toContain("Call the dentist");
    expect(log).toContain("Refused");
    expect(log).not.toContain("someone else");
    expect(writes()).toEqual([]);
  });

  it("a history that failed to load is an error with a retry, never 'nothing yet'", async () => {
    connections = [oauthConn()];
    activityFails = true;
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-app-c1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("connected-app-history-c1"));
    await waitFor(() => expect(screen.getByTestId("mcp-activity-c1-error")).toBeTruthy());
    expect(screen.queryByTestId("mcp-activity-c1-empty")).toBeNull();
  });

  it("a permission change is a draft until Save; Cancel writes nothing", async () => {
    connections = [oauthConn()];
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-app-c1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("connected-app-permissions-c1"));
    fireEvent.change(screen.getByTestId("edit-c1-cat-finance"), { target: { value: "none" } });
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByText("Cancel"));
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByTestId("connected-app-permissions-c1"));
    expect((screen.getByTestId("edit-c1-cat-finance") as HTMLSelectElement).value).toBe("read");
    fireEvent.change(screen.getByTestId("edit-c1-cat-finance"), { target: { value: "none" } });
    fireEvent.click(screen.getByTestId("connected-app-save-c1"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ method: "PATCH", url: "/api/connected-apps/c1" });
    expect(writes()[0].body.grant.categories).toMatchObject({ tasks: "write", finance: "none" });
    await waitFor(() => expect(screen.getByTestId("connected-app-grant-c1").textContent).toBe("Tasks: read & add"));
  });

  it("revoking takes two taps", async () => {
    connections = [oauthConn()];
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-app-c1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("connected-app-revoke-c1"));
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("connected-app-revoke-c1").textContent).toMatch(/Tap again/);
    fireEvent.click(screen.getByTestId("connected-app-revoke-c1"));
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
    expect(writes()).toEqual([{ method: "DELETE", url: "/api/connected-apps/c1", body: undefined }]);
  });

  it("the whole activity log names the app of each entry", async () => {
    activity = [entry({ connectionName: "Claude" }), entry({ connectionId: "c2", connectionName: "Cursor" })];
    mount(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByTestId("connected-apps-empty")).toBeTruthy());
    expect(calls.some((c) => c.url.startsWith("/api/connected-apps/activity"))).toBe(false);
    fireEvent.click(screen.getByTestId("mcp-activity-toggle"));
    await waitFor(() => expect(screen.getByTestId("mcp-activity-all")).toBeTruthy());
    expect(screen.getByTestId("mcp-activity-all").textContent).toContain("Claude");
    expect(screen.getByTestId("mcp-activity-all").textContent).toContain("Cursor");
  });
});

describe("Connect to Portol", () => {
  it("names the app, the account and where access goes; opening it grants nothing; the default is read only", async () => {
    mount(<OAuthAuthorizePage />);
    expect(screen.getByTestId("oauth-loading")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("oauth-client-name").textContent).toBe("Claude"));
    expect(screen.getByTestId("oauth-returns-to").textContent).toBe("claude.ai");
    expect(document.body.textContent).toContain("me@example.com");
    expect(screen.getByTestId("oauth-preset-read").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("oauth-summary").textContent).toContain("Read access to everything");
    expect(writes()).toEqual([]);
    const info = calls.find((c) => c.url.startsWith("/api/oauth/authorize-info"))!;
    expect(new URL(info.url, "http://x").searchParams.get("client_id")).toBe("pc_x");
  });

  it("Allow grants exactly what was picked and sends the person back to the app", async () => {
    mount(<OAuthAuthorizePage />);
    await waitFor(() => expect(screen.getByTestId("oauth-client-name")).toBeTruthy());
    fireEvent.change(screen.getByTestId("oauth-cat-tasks"), { target: { value: "write" } });
    fireEvent.change(screen.getByTestId("oauth-cat-finance"), { target: { value: "none" } });
    fireEvent.click(screen.getByTestId("oauth-allow"));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/cb?code=portol_code_x&state=s"));
    const sent = writes();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("/api/oauth/approve");
    expect(sent[0].body).toMatchObject({ client_id: "pc_x", redirect_uri: "https://claude.ai/cb", code_challenge: "abc", state: "s" });
    expect(sent[0].body.grant.categories).toMatchObject({ tasks: "write", finance: "none", journal: "read" });
    expect(screen.getByTestId("oauth-done").textContent).toMatch(/Connected apps/);
  });

  it("Cancel grants nothing and returns access_denied", async () => {
    mount(<OAuthAuthorizePage />);
    await waitFor(() => expect(screen.getByTestId("oauth-client-name")).toBeTruthy());
    fireEvent.click(screen.getByTestId("oauth-cancel"));
    expect(assign).toHaveBeenCalledWith("https://claude.ai/cb?error=access_denied&state=s");
    expect(writes()).toEqual([]);
  });

  it("nothing at all cannot be allowed", async () => {
    mount(<OAuthAuthorizePage />);
    await waitFor(() => expect(screen.getByTestId("oauth-client-name")).toBeTruthy());
    for (const c of Object.keys(uniformGrant("none").categories)) fireEvent.change(screen.getByTestId(`oauth-cat-${c}`), { target: { value: "none" } });
    expect((screen.getByTestId("oauth-allow") as HTMLButtonElement).disabled).toBe(true);
  });

  it("an invalid request shows the server's reason, no Allow button, and sends the person nowhere", async () => {
    infoFails = "This app is not registered with Portol. Start the connection again from the app.";
    mount(<OAuthAuthorizePage />);
    await waitFor(() => expect(screen.getByTestId("oauth-error").textContent).toMatch(/not registered/));
    expect(screen.queryByTestId("oauth-allow")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("a failed approval says nothing was granted and stays on the screen", async () => {
    approveFails = true;
    mount(<OAuthAuthorizePage />);
    await waitFor(() => expect(screen.getByTestId("oauth-client-name")).toBeTruthy());
    fireEvent.click(screen.getByTestId("oauth-allow"));
    await waitFor(() => expect(screen.getByTestId("oauth-allow-error")).toBeTruthy());
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId("oauth-allow")).toBeTruthy();
  });
});
