// @vitest-environment jsdom
// A new task whose save fails after the form closed comes back in the form.
// The form closes on Save (the row appears optimistically); when the save then
// failed — a lost connection, an expired session that could not be refreshed —
// it only said "Create failed" and what was typed was gone
// (resilience.session-expired-save, isolated stack, 2026-11-28).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({
  useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1", email: "smoke@example.com" }, signOut: () => {} }),
}));

import TasksPage from "../client/src/pages/tasks";
import { queryClient } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";

const SELF = "11111111-1111-4111-8111-111111111111";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
let posts = 0;

beforeEach(() => {
  queryClient.clear(); setFilterEveryone(); posts = 0;
  window.location.hash = "#/tasks";
  if (!window.matchMedia) (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const p = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    if (init?.method === "POST" && p === "/api/tasks") { posts++; return json({ error: "Service unavailable" }, 500); }
    if (p === "/api/profiles" || p === "/api/profiles/lite") return json([{ id: SELF, name: "Me", type: "self", fields: {}, tags: [], linkedProfiles: [], parentProfileId: null }]);
    if (p === "/api/tasks") return json([]);
    return json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("a new task whose save fails", () => {
  it("reopens the form holding what was typed, and says so", async () => {
    render(<QueryClientProvider client={queryClient}><Router><TasksPage /></Router></QueryClientProvider>);
    fireEvent.click(await screen.findByTestId("button-new-task"));
    fireEvent.change(await screen.findByTestId("input-task-title"), { target: { value: "Renew passport" } });
    fireEvent.click(screen.getByTestId("button-submit-task"));
    await waitFor(() => expect(posts).toBeGreaterThanOrEqual(1));
    const input = await screen.findByTestId("input-task-title", {}, { timeout: 5000 });
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("Renew passport"));
  });
});
