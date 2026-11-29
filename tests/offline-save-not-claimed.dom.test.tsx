// @vitest-environment jsdom
// A save the device cannot send yet is not shown as saved, and leaving the tab
// warns while it is held (integrity run 2026-11-28, resilience.offline-save:
// offline, the new task was listed like any saved task and closing the tab
// before reconnecting lost it without a word).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useMutation, onlineManager } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({
  useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1", email: "smoke@example.com" }, signOut: () => {} }),
}));

import TasksPage from "../client/src/pages/tasks";
import { queryClient } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";
import { PendingWritesGuard } from "../client/src/components/PendingWritesGuard";

const SELF = "11111111-1111-4111-8111-111111111111";
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
const leaveWarns = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
const setOnline = (v: boolean) => { Object.defineProperty(window.navigator, "onLine", { value: v, configurable: true }); window.dispatchEvent(new Event(v ? "online" : "offline")); };

beforeEach(() => {
  queryClient.clear(); setFilterEveryone();
  window.location.hash = "#/tasks";
  if (!window.matchMedia) (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setOnline(true); onlineManager.setOnline(true); });

describe("a save that has not reached the server", () => {
  it("the new task's row says it is not saved yet while offline", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      const p = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
      if (init?.method === "POST" && p === "/api/tasks") return new Promise<Response>(() => {}); // never answered
      if (p === "/api/profiles" || p === "/api/profiles/lite") return json([{ id: SELF, name: "Me", type: "self", fields: {}, tags: [], linkedProfiles: [], parentProfileId: null }]);
      if (p === "/api/tasks") return json([]);
      return json({});
    }));
    render(<QueryClientProvider client={queryClient}><Router><TasksPage /></Router></QueryClientProvider>);
    fireEvent.click(await screen.findByTestId("button-new-task"));
    fireEvent.change(await screen.findByTestId("input-task-title"), { target: { value: "Pick up prescription" } });
    act(() => setOnline(false));
    fireEvent.click(screen.getByTestId("button-submit-task"));
    const label = await screen.findByText(/not saved yet/i, {}, { timeout: 5000 });
    expect(label.getAttribute("data-testid")).toMatch(/^task-unsaved-/);
  });

  it("leaving the tab warns while a write is pending, and not after it lands", async () => {
    const qc = new QueryClient();
    let finish!: () => void;
    function Saver() {
      const m = useMutation({ mutationFn: () => new Promise<void>((r) => { finish = r; }) });
      return <button onClick={() => m.mutate()}>save</button>;
    }
    render(<QueryClientProvider client={qc}><PendingWritesGuard /><Saver /></QueryClientProvider>);
    expect(leaveWarns()).toBe(false);
    fireEvent.click(screen.getByText("save"));
    await waitFor(() => expect(leaveWarns()).toBe(true));
    await act(async () => { finish(); });
    await waitFor(() => expect(leaveWarns()).toBe(false));
  });
});
