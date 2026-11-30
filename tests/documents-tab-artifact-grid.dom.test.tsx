// @vitest-environment jsdom
//
// Owner, 2026-11-30 (two screenshots): "the grid style [of Artifacts] should
// be in the documents tab in the dashboard". The Documents tab of the Linked
// hub (client/src/pages/trackers.tsx, /linked?tab=documents) draws each
// document with the Artifacts card (components/artifacts/ArtifactCard.tsx):
// title, type and owner chips, what it holds, when, share and ⋯. Opening the
// tab writes nothing (Rule 3) and delete asks first (Rule 8).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import TrackersPage from "../client/src/pages/trackers";
import { queryClient } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";

const SELF = "11111111-1111-4111-8111-111111111111";
const DOC = "d0000000-0000-4000-8000-000000000001";

let writes: Array<{ method: string; url: string }> = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  writes = [];
  try { sessionStorage.clear(); localStorage.clear(); } catch { /* ignore */ }
  queryClient.clear();
  setFilterEveryone();
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = String(input);
    const method = String(init?.method || "GET").toUpperCase();
    if (method !== "GET") { writes.push({ method, url }); return json({ ok: true }); }
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    if (path === "/api/profiles") return json([{ id: SELF, name: "Robert", type: "self", fields: {}, tags: [], linkedProfiles: [], parentProfileId: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
    if (path === "/api/documents") return json([{
      id: DOC, name: "Car Detailing Service Receipt", type: "receipt", mimeType: "application/pdf", hasFile: true,
      linkedProfiles: [SELF], extractedData: { tax: "$0.00" }, tags: [], createdAt: "2026-08-17T10:00:00Z",
    }]);
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderTab() {
  window.history.replaceState(null, "", "/linked?tab=documents");
  const hook = () => ["/linked?tab=documents", () => {}] as [string, (to: string) => void];
  return render(
    <QueryClientProvider client={queryClient}>
      <Router hook={hook as any}><TrackersPage /></Router>
    </QueryClientProvider>,
  );
}

describe("Documents tab grid is the Artifacts card", () => {
  it("draws each document as an Artifacts card with its type, owner and contents", async () => {
    renderTab();
    const slot = await screen.findByTestId(`global-doc-${DOC}`, {}, { timeout: 5000 });
    const card = within(slot).getByTestId(`artifact-card-${DOC}`);
    expect(within(card).getByText("Car Detailing Service Receipt")).toBeTruthy();
    expect(within(card).getByTestId(`artifact-owners-${DOC}`).textContent).toContain("Robert");
    expect(card.textContent).toMatch(/Tax: \$0\.00/);
    expect(within(card).getByTestId(`button-more-${DOC}`)).toBeTruthy();
    expect(writes).toEqual([]);
  });

  it("Delete from the card's menu asks first and writes nothing yet", async () => {
    renderTab();
    const slot = await screen.findByTestId(`global-doc-${DOC}`, {}, { timeout: 5000 });
    const more = within(slot).getByTestId(`button-more-${DOC}`);
    fireEvent.keyDown(more, { key: "Enter" });
    const del = await screen.findByTestId(`button-delete-${DOC}`);
    fireEvent.click(del);
    await waitFor(() => expect(screen.getAllByRole("alertdialog").length).toBeGreaterThan(0));
    expect(writes).toEqual([]);
  });
});
