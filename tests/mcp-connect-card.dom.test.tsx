// @vitest-environment jsdom
//
// Settings → Connect an AI app (client/src/components/settings/McpConnectCard.tsx).
//  - Opening the card only READS; a key is made on the tap, with the access picked.
//  - The key is shown once, with the address form for apps that take only an address.
//  - Loading, failed and empty are three things (Rule 7).
//  - Revoking takes two taps (Rule 8).
import React from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
let keys: any[] = [];
let listFails = false;
const TOKEN = "portol_dGVzdA.SECRETSECRETSECRETSECRETSECRETSECRET12";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
    calls.push({ method, url, body });
    let data: any = {};
    if (method === "GET" && url === "/api/mcp-keys") {
      if (listFails) throw new Error("500: boom");
      data = { keys, max: 10 };
    } else if (method === "POST" && url === "/api/mcp-keys") {
      const key = { id: `k${keys.length + 1}`, name: body.name, access: body.access, hint: "ET12", createdAt: "2026-11-30T10:00:00Z", lastUsedAt: null };
      keys = [...keys, key];
      data = { key, token: TOKEN, keys, max: 10 };
    } else if (method === "DELETE") {
      keys = keys.filter((k) => `/api/mcp-keys/${k.id}` !== url);
      data = { keys, max: 10 };
    }
    return { ok: true, json: async () => data };
  }),
}));

import { McpConnectCard, mcpServerUrl } from "../client/src/components/settings/McpConnectCard";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><McpConnectCard /></QueryClientProvider>);
}
const writes = () => calls.filter((c) => c.method !== "GET");

beforeEach(() => { calls.length = 0; keys = []; listFails = false; });
afterEach(cleanup);

describe("McpConnectCard", () => {
  it("the server address is a web address even inside the native shell", () => {
    expect(mcpServerUrl("https://portol.me")).toBe("https://portol.me/api/mcp");
    expect(mcpServerUrl("capacitor://localhost")).toBe("https://portol.me/api/mcp");
  });

  it("opening it only reads; an account with no keys says nothing outside can reach it", async () => {
    mount();
    expect(screen.getByTestId("mcp-keys-loading").textContent).toBe("Loading…");
    await waitFor(() => expect(screen.getByTestId("mcp-keys-empty")).toBeTruthy());
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("mcp-url").textContent).toMatch(/\/api\/mcp$/);
  });

  it("a failed list is an error with a retry, never 'no keys', and no key can be made blind", async () => {
    listFails = true;
    mount();
    await waitFor(() => expect(screen.getByTestId("mcp-keys-error")).toBeTruthy());
    expect(screen.queryByTestId("mcp-keys-empty")).toBeNull();
    expect((screen.getByTestId("mcp-key-create") as HTMLButtonElement).disabled).toBe(true);
    listFails = false;
    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => expect(screen.getByTestId("mcp-keys-empty")).toBeTruthy());
  });

  it("makes a key with the name and access picked, shows it once, and lists it without the secret", async () => {
    mount();
    await waitFor(() => expect(screen.getByTestId("mcp-keys-empty")).toBeTruthy());
    fireEvent.change(screen.getByTestId("mcp-key-name"), { target: { value: "Claude" } });
    fireEvent.click(screen.getByTestId("mcp-access-write"));
    fireEvent.click(screen.getByTestId("mcp-key-create"));
    await waitFor(() => expect(screen.getByTestId("mcp-fresh-key")).toBeTruthy());
    expect(writes()).toEqual([{ method: "POST", url: "/api/mcp-keys", body: { name: "Claude", access: "write" } }]);
    expect(screen.getByTestId("mcp-token").textContent).toBe(TOKEN);
    expect(screen.getByTestId("mcp-token-url").textContent).toMatch(new RegExp(`/api/mcp/${TOKEN.replace(".", "\\.")}$`));
    const row = screen.getByTestId("mcp-key-k1");
    expect(row.textContent).toContain("Claude");
    expect(row.textContent).toContain("Read and add");
    expect(row.textContent).not.toContain(TOKEN);

    fireEvent.click(screen.getByTestId("mcp-fresh-done"));
    expect(screen.queryByTestId("mcp-fresh-key")).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("the default access is read only", async () => {
    mount();
    await waitFor(() => expect(screen.getByTestId("mcp-keys-empty")).toBeTruthy());
    fireEvent.click(screen.getByTestId("mcp-key-create"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body.access).toBe("read");
  });

  it("revoking takes two taps", async () => {
    keys = [{ id: "k1", name: "Cursor", access: "full", hint: "abcd", createdAt: "2026-11-01T10:00:00Z", lastUsedAt: null }];
    mount();
    await waitFor(() => expect(screen.getByTestId("mcp-key-k1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("mcp-key-revoke-k1"));
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("mcp-key-revoke-k1").textContent).toMatch(/Tap again/);
    fireEvent.click(screen.getByTestId("mcp-key-revoke-k1"));
    await waitFor(() => expect(screen.getByTestId("mcp-keys-empty")).toBeTruthy());
    expect(writes()).toEqual([{ method: "DELETE", url: "/api/mcp-keys/k1", body: undefined }]);
  });
});
