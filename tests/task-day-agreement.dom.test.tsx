// @vitest-environment jsdom
//
// Owner, 2026-12-02 (two screenshots): the dashboard's Tasks card read
// "4 Left · 0 Overdue · 2 Done" while the Tasks page read "2 of 2 done today",
// and a weekly chore was "Completed" on one screen and open on the other.
// "Implement a single authoritative task calculation service shared by the
// dashboard, Tasks page, calendar, AI chat … add cross-screen consistency
// tests that verify actual displayed values."
//
// This mounts the dashboard's Tasks card, the header chip and the Tasks page
// TOGETHER, over one stubbed server, in one selected profile scope, and reads
// the numbers each one DRAWS — then completes, reopens, adds and deletes a task
// on the Tasks page and reads them all again. The chat's numbers are the
// same module over the same scoped list (taskDayLine).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, within, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
const toasts: any[] = [];
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: any) => { toasts.push(t); } }), toast: (t: any) => { toasts.push(t); } }));

import TasksPage from "../client/src/pages/tasks";
import { ExecutiveBriefing } from "../client/src/components/dashboard/ExecutiveBriefing";
import { HubKpiStrip } from "../client/src/components/hub/HubKpiStrip";
import { queryClient, BROWSER_TIMEZONE } from "../client/src/lib/queryClient";
import { setFilterEveryone, setFilterSelected } from "../client/src/lib/profileFilter";
import { getUserToday, addDays } from "../shared/timezone";
import { liveTasks, summarizeTaskDay, taskDayLine } from "../shared/task-day";

const SELF = "11111111-1111-4111-8111-111111111111";
const MAX = "22222222-2222-4222-8222-222222222222";
const base = { tags: [], notes: "", documents: [], linkedProfiles: [], createdAt: "2026-01-09T20:42:00Z", updatedAt: "2026-01-09T20:42:00Z" };
const PROFILES = [
  { ...base, id: SELF, name: "Robin", type: "self", fields: {}, parentProfileId: null },
  { ...base, id: MAX, name: "Max", type: "pet", fields: {}, parentProfileId: SELF },
];
const T = getUserToday(BROWSER_TIMEZONE);
const nowIso = () => new Date().toISOString();
const task = (id: string, title: string, o: Record<string, unknown> = {}) => ({
  id, title, status: "todo", priority: "medium", linkedProfiles: [SELF], tags: [],
  createdAt: "2026-01-09T20:51:17Z", updatedAt: "2026-01-09T20:51:40Z", ...o,
});

let tasks: any[];
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const inScope = (url: string, rows: any[]) => {
  const ids = new URLSearchParams(url.split("?")[1] || "").get("profileIds");
  return ids ? rows.filter((t) => (t.linkedProfiles || []).some((p: string) => ids.split(",").includes(p))) : rows;
};

beforeEach(() => {
  queryClient.clear();
  toasts.length = 0;
  setFilterSelected([SELF], ["Robin"]);
  window.location.hash = "#/tasks";
  tasks = [
    task("late", "Renew passport", { dueDate: addDays(T, -2) }),
    task("call", "Call the plumber", { dueDate: T }),
    task("mow", "Mow the lawn", { dueDate: T, tags: ["recur:weekly", "rdone:0"] }),
    // A weekly chore whose date was done today: that OCCURRENCE is done, and
    // the next one (next week) is its own open row.
    task("trash", "Put out the trash", { dueDate: T, status: "done", completedAt: nowIso(), updatedAt: nowIso(), tags: ["recur:weekly", "rdone:1"] }),
    task("trash-2", "Put out the trash", { dueDate: addDays(T, 7), tags: ["recur:weekly", "rdone:1"] }),
    task("gym", "Gym", { dueDate: T, status: "done", completedAt: nowIso(), updatedAt: nowIso() }),
    task("oil", "Change oil", { dueDate: addDays(T, 3) }),
    task("someday", "Clean the garage"),
    task("old", "Old chore", { status: "done", dueDate: addDays(T, -9), completedAt: "2026-01-01T10:00:00Z", updatedAt: "2026-01-01T10:00:00Z" }),
    // Another person's task due today: outside the selected scope everywhere.
    task("max-vet", "Vet checkup", { dueDate: T, linkedProfiles: [MAX] }),
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const p = url.split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    const body = init?.body ? JSON.parse(init.body) : null;
    if (method === "PATCH" && /^\/api\/tasks\/[^/]+$/.test(p)) {
      const row = tasks.find((x) => x.id === p.split("/")[3])!;
      Object.assign(row, body, body?.status === "done" ? { completedAt: nowIso(), updatedAt: nowIso() } : body?.status === "todo" ? { completedAt: null, updatedAt: nowIso() } : {});
      // What the storage layer does when a routine's date is done: the next one.
      if (body?.status === "done" && row.id === "mow" && !tasks.some((x) => x.id === "mow-2")) {
        tasks.push({ ...row, id: "mow-2", status: "todo", completedAt: null, dueDate: addDays(T, 7), createdAt: nowIso() });
      }
      return json(row);
    }
    if (method === "DELETE" && /^\/api\/tasks\/[^/]+$/.test(p)) {
      const id = p.split("/")[3];
      tasks = tasks.filter((x) => x.id !== id);
      return json({ success: true, deletedIds: [id] });
    }
    if (method === "POST" && p === "/api/tasks") {
      const row = { id: "new-1", status: "todo", tags: [], ...body, linkedProfiles: body.linkedProfiles?.length ? body.linkedProfiles : [SELF], createdAt: nowIso(), updatedAt: nowIso() };
      tasks.push(row);
      return json(row);
    }
    if (p === "/api/profiles" || p === "/api/profiles/lite") return json(PROFILES);
    if (p === "/api/tasks") return json(inScope(url, tasks));
    if (p.startsWith("/api/preferences/")) return json({ value: null });
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setFilterEveryone(); });

async function renderAll() {
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={(() => ["/tasks", () => {}]) as any}>
        <div data-testid="screen-hub"><HubKpiStrip /></div>
        <div data-testid="screen-dashboard">
          <ExecutiveBriefing filterMode="selected" filterIds={[SELF]} stats={{}} enhanced={{ financeSnapshot: {}, expiringDocuments: [] }} />
        </div>
        <TasksPage />
      </Router>
    </QueryClientProvider>,
  );
  await screen.findByTestId("tasks-board");
  await screen.findByTestId("exec-tasks-stats");
}

/** What each screen DRAWS. */
function shown() {
  const txt = (id: string) => screen.getByTestId(id).textContent || "";
  const num = (id: string) => Number((txt(id).match(/\d+/) || ["NaN"])[0]);
  const ring = txt("tasks-ring-value").match(/(\d+) of (\d+)/)!;
  const overdueLink = screen.queryByTestId("tasks-progress-overdue");
  // The chip's figure and its "N late" are separate elements: read the leaves.
  const leaves = Array.from(screen.getByTestId("hub-kpi-tasks").querySelectorAll("*"))
    .filter((el) => el.children.length === 0).map((el) => (el.textContent || "").trim()).filter(Boolean);
  const chipLate = leaves.find((x) => /^\d+ late$/.test(x));
  const chipValue = leaves.find((x) => /^\d+$/.test(x));
  return {
    dashboard: { left: num("exec-tasks-stat-remaining"), overdue: num("exec-tasks-stat-overdue"), done: num("exec-tasks-stat-done") },
    chip: { left: Number(chipValue), overdue: chipLate ? Number(chipLate.split(" ")[0]) : 0 },
    tasksPage: { left: num("tasks-tab-count-today"), overdue: overdueLink ? num("tasks-progress-overdue") : 0, done: Number(ring[1]), ringTotal: Number(ring[2]) },
  };
}

/** What the chat states, over the same scoped list. */
function chatSays(): string {
  const scoped = inScope(`?profileIds=${SELF}`, tasks);
  return taskDayLine(summarizeTaskDay(liveTasks(scoped, T), T, BROWSER_TIMEZONE));
}

function expectAgreement(left: number, overdue: number, done: number) {
  const s = shown();
  expect(s.dashboard).toEqual({ left, overdue, done });
  expect(s.chip).toEqual({ left, overdue });
  expect(s.tasksPage).toEqual({ left, overdue, done, ringTotal: left + done });
  const chat = chatSays();
  expect(chat).toContain(`${left} left today`);
  expect(chat).toContain(`${done} done today`);
  expect(chat).toContain(`${overdue} overdue`);
}

describe("one task day on every screen (owner, 2026-12-02)", () => {
  it("the dashboard card, the header chip, the Tasks page and the chat show the same left / overdue / done today", async () => {
    await renderAll();
    // Left today: the plumber and the lawn (Max's vet visit is outside the
    // scope; the trash and the gym are done; the passport is overdue; the
    // oil change and next week's trash are upcoming; the garage has no date).
    await waitFor(() => expectAgreement(2, 1, 2));
    expect(chatSays()).toContain("2 upcoming");
    // The dashboard lists today's agenda, never a done occurrence as open.
    const today = within(screen.getByTestId("screen-dashboard")).getByTestId("exec-tasks-today");
    expect(within(today).queryByTestId("exec-task-row-trash")).toBeNull();
    expect(within(today).queryByTestId("exec-task-row-trash-2")).toBeNull();
    expect(within(today).getByTestId("exec-task-row-late")).toBeTruthy();
  });

  it("a repeating task's occurrences are independent: today's is done, next week's is open and upcoming", async () => {
    await renderAll();
    const page = screen.getByTestId("page-tasks");
    await waitFor(() => expect(within(page).getByTestId("card-task-trash").getAttribute("data-done")).toBe("true"));
    expect(within(page).getByTestId("text-task-kind-trash").textContent).toMatch(/next /);
    // Next week's occurrence is not on Today, and is open under Due Soon.
    expect(within(page).queryByTestId("card-task-trash-2")).toBeNull();
    fireEvent.click(within(page).getByTestId("tasks-tab-soon"));
    expect(within(page).getByTestId("card-task-trash-2").getAttribute("data-done")).toBeNull();
    expect(within(page).getByTestId("task-badge-trash-2").textContent).not.toContain("Completed");
  });

  it("completing, reopening, adding and deleting on the Tasks page moves every screen", async () => {
    await renderAll();
    await waitFor(() => expectAgreement(2, 1, 2));
    const page = screen.getByTestId("page-tasks");

    // Complete today's lawn: left 1, done 3 everywhere; next week's lawn is upcoming.
    fireEvent.click(within(page).getByTestId("checkbox-task-mow"));
    await waitFor(() => expectAgreement(1, 1, 3));
    expect(chatSays()).toContain("3 upcoming");

    // Reopen it (the same row, once its save has answered): back to left 2, done 2.
    await waitFor(() => expect(within(page).getByTestId("checkbox-task-mow").getAttribute("aria-busy")).toBeNull());
    fireEvent.click(within(page).getByTestId("checkbox-task-mow"));
    await waitFor(() => expectAgreement(2, 1, 2));

    // Complete the overdue passport: overdue 0, done today 3.
    fireEvent.click(within(page).getByTestId("checkbox-task-late"));
    await waitFor(() => expectAgreement(2, 0, 3));

    // Delete the plumber (two taps): left 1 everywhere.
    fireEvent.click(within(page).getByTestId("task-delete-call"));
    fireEvent.click(within(page).getByTestId("task-delete-call"));
    await waitFor(() => expectAgreement(1, 0, 3));

    // Add a task due today from the quick add: left 2 everywhere.
    const box = within(page).getByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Pay rent today" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(tasks.some((t) => t.id === "new-1" && t.dueDate === T)).toBe(true));
    await waitFor(() => expectAgreement(2, 0, 3));
  });

  it("rescheduling a task to tomorrow takes it off 'left today' everywhere", async () => {
    await renderAll();
    await waitFor(() => expectAgreement(2, 1, 2));
    const { apiRequest } = await import("../client/src/lib/queryClient");
    const { invalidateDomain } = await import("../client/src/lib/cache-bus");
    await apiRequest("PATCH", "/api/tasks/call", { dueDate: addDays(T, 1) });
    invalidateDomain("tasks");
    await waitFor(() => expectAgreement(1, 1, 2));
    expect(chatSays()).toContain("3 upcoming");
  });
});
