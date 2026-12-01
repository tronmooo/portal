// @vitest-environment jsdom
//
// The Tasks page's Routines section (owner, 2026-12-01: "I literally pressed
// it and it's still there"). A repeating task is a routine, listed apart from
// one-time tasks. "Done for today" marks ONE date: the card says so and names
// the next date, and there is no button to press again until that next date
// has loaded — the three taps that completed Dec 1, Dec 8 and Dec 15 on
// production cannot happen here.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
const toasts: Array<{ title?: string }> = [];
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: any) => { toasts.push(t); } }), toast: (t: any) => { toasts.push(t); } }));

import TasksPage from "../client/src/pages/tasks";
import { queryClient } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";

const SELF = "11111111-1111-4111-8111-111111111111";
const base = { tags: [], notes: "", documents: [], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" };
const PROFILES = [{ ...base, id: SELF, name: "Robin", type: "self", fields: {}, linkedProfiles: [], parentProfileId: null }];

let tasks: any[];
let patches: Array<{ url: string; body: any }>;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T18:00:00"));
  queryClient.clear();
  setFilterEveryone();
  patches = [];
  toasts.length = 0;
  tasks = [
    { id: "mow-1", title: "Mow the lawn", status: "todo", priority: "medium", dueDate: "2026-12-01", dueTime: "09:00",
      tags: ["recur:weekly", "rdone:1"], linkedProfiles: [SELF], createdAt: "2026-09-17T14:28:39Z", updatedAt: "2026-09-17T14:28:39Z" },
    { id: "mow-0", title: "Mow the lawn", status: "done", priority: "medium", dueDate: "2026-11-24", dueTime: "09:00",
      tags: ["recur:weekly"], linkedProfiles: [SELF], createdAt: "2026-09-10T00:00:00Z", updatedAt: "2026-11-24T00:00:00Z" },
    { id: "passport", title: "Renew passport", status: "todo", priority: "high", tags: [], linkedProfiles: [SELF], createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const p = url.split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    if (method === "PATCH" && p.startsWith("/api/tasks/")) {
      const id = p.split("/")[3];
      const body = JSON.parse(init.body);
      patches.push({ url: p, body });
      const row = tasks.find(t => t.id === id)!;
      Object.assign(row, body);
      // What the storage layer does: the next week's row is created.
      if (body.status === "done" && id === "mow-1") {
        tasks.push({ ...row, id: "mow-2", status: "todo", dueDate: "2026-12-08", tags: ["recur:weekly", "rdone:2"], createdAt: new Date().toISOString() });
      }
      return json(row);
    }
    if (p === "/api/profiles" || p === "/api/profiles/lite") return json(PROFILES);
    if (p === "/api/tasks") return json(tasks);
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); setFilterEveryone(); });

function renderTasks() {
  return render(
    <QueryClientProvider client={queryClient}>
      <Router hook={(() => ["/tasks", () => {}]) as any}><TasksPage /></Router>
    </QueryClientProvider>,
  );
}

describe("Tasks page: routines are their own section", () => {
  it("lists the repeating task under Routines, not with the one-time tasks", async () => {
    renderTasks();
    const routines = await screen.findByTestId("tasks-routines");
    expect(within(routines).getByText("Mow the lawn")).toBeTruthy();
    const mine = screen.getByTestId("tasks-group-mine");
    expect(within(mine).getByText("Renew passport")).toBeTruthy();
    expect(within(mine).queryByText("Mow the lawn")).toBeNull();
    // The routine says when it is due and when it was last done.
    expect(screen.getByTestId("routine-when-mow-1").textContent).toBe("Due today");
    expect(screen.getByTestId("routine-last-mow-1").textContent).toBe("Last done Tue, Nov 24");
    // Its completion is history of the routine, not a one-time completed task.
    expect(screen.queryByTestId("tasks-group-done-toggle-mine")).toBeNull();
    expect(screen.getByTestId("tasks-routines-history-toggle").textContent).toContain("Show 1 past completion");
  });

  it("Done marks one date, says which and what is next, and offers no second tap", async () => {
    renderTasks();
    const done = await screen.findByTestId("routine-done-mow-1");
    expect(done.textContent).toContain("Done for today");
    fireEvent.click(done);
    // At once: the card says what happened, and the button is gone.
    await waitFor(() => expect(screen.getByText(/Done for today · next Tue, Dec 8/)).toBeTruthy());
    expect(screen.queryByTestId("routine-done-mow-1")).toBeNull();
    expect(screen.queryByTestId("routine-done-mow-2")).toBeNull();
    expect(patches).toEqual([{ url: "/api/tasks/mow-1", body: { status: "done" } }]);
    await waitFor(() => expect(toasts.map(t => t.title)).toContain("Mow the lawn: done for today. Next: Tue, Dec 8."));
    // The next week's row has loaded under the same card, still in its done
    // state — a quick second tap has nothing to land on.
    await waitFor(() => expect(tasks.some(t => t.id === "mow-2")).toBe(true));
    await waitFor(() => expect(document.querySelector('[data-record-id="mow-2"]')).toBeTruthy());
    expect(screen.queryByTestId("routine-done-mow-2")).toBeNull();
    // Then it is the plain routine again: next Tue, Dec 8, last done today.
    vi.setSystemTime(new Date(Date.now() + 5000));
    await waitFor(() => expect(screen.getByTestId("routine-when-mow-2").textContent).toBe("Next: Tue, Dec 8"), { timeout: 3000 });
    expect(screen.getByTestId("routine-last-mow-2").textContent).toBe("Last done today");
    expect(screen.getByTestId("routine-done-mow-2").textContent).toContain("Done for Tue, Dec 8");
    expect(patches.length).toBe(1);
  });

  it("a refused second completion (ROUTINE_JUST_COMPLETED) says nothing more was done", async () => {
    const realFetch = (globalThis.fetch as any);
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "PATCH") {
        return json({ error: "Mow the lawn was just marked done. The next one is Tue, Dec 8; it was not marked done.", code: "ROUTINE_JUST_COMPLETED" }, 409);
      }
      return realFetch(input, init);
    }));
    renderTasks();
    fireEvent.click(await screen.findByTestId("routine-done-mow-1"));
    await waitFor(() => expect(toasts.map(t => t.title).join("|")).toMatch(/it was not marked done/));
    // The card is back to the routine as stored.
    await waitFor(() => expect(screen.getByTestId("routine-when-mow-1").textContent).toBe("Due today"));
  });
});

describe("Tasks page: the quick add (I want to…)", () => {
  it("Enter files a one-time task, reading a date out of the words", async () => {
    const posts: any[] = [];
    const realFetch = (globalThis.fetch as any);
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      const p = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
      if (String(init?.method || "").toUpperCase() === "POST" && p === "/api/tasks") {
        const body = JSON.parse(init.body);
        posts.push(body);
        return json({ id: "new-1", ...body });
      }
      return realFetch(input, init);
    }));
    renderTasks();
    const box = await screen.findByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Call the plumber tomorrow" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0].title).toBe("Call the plumber");
    expect(posts[0].dueDate).toBe("2026-12-02");
    expect(posts[0].tags).toBeUndefined();
    await waitFor(() => expect(toasts.map(t => t.title)).toContain('"Call the plumber" added'));
    expect(box.value).toBe("");
  });

  it("a failed save puts what was typed back in the box", async () => {
    const realFetch = (globalThis.fetch as any);
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "POST") return json({ error: "Server busy" }, 500);
      return realFetch(input, init);
    }));
    renderTasks();
    const box = await screen.findByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Buy stamps" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("Buy stamps"));
    expect(toasts.map(t => t.title)).toContain("Couldn't add the task");
  });
});
