// @vitest-environment jsdom
//
// Rule 8 on Settings → Import from ChatGPT → Import history: Undo deletes every
// record an import made, so it takes two taps. It went on the first tap
// (integrity run ui-gaps-b.statement-import, 2026-11-28). The first tap arms
// ("Tap again to undo"); only the second writes.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import { ChatGPTImportHistory } from "../client/src/components/ChatGPTImportDialog";
import { queryClient } from "../client/src/lib/queryClient";

const BATCH = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
let writes: Array<{ method: string; path: string }> = [];

beforeEach(() => {
  queryClient.clear();
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    if (method !== "GET") { writes.push({ method, path }); return json({ ok: true, removed: 4, restored: 0 }); }
    if (path === "/api/finance-import/history") return json({ items: [{ id: BATCH, status: "committed", createdAt: "2026-11-28T10:00:00Z", summary: { created: 4 } }] });
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Import history", () => {
  it("Undo takes two taps", async () => {
    render(<QueryClientProvider client={queryClient}><ChatGPTImportHistory /></QueryClientProvider>);
    // Found by its label, not its test id: the guard must fail on the OLD
    // one-tap button too, not merely on a missing id.
    const btn = await screen.findByRole("button", { name: /undo/i });
    fireEvent.click(btn);
    await new Promise((r) => setTimeout(r, 100));
    expect(writes).toEqual([]);
    expect(btn.textContent).toMatch(/tap again/i);
    expect(btn.getAttribute("data-testid")).toBe(`btn-import-undo-${BATCH}`);
    fireEvent.click(btn);
    await waitFor(() => expect(writes).toEqual([{ method: "POST", path: `/api/finance-import/${BATCH}/undo` }]));
  });
});
