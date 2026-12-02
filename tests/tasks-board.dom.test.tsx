// @vitest-environment jsdom
//
// The Tasks page is the owner's board (2026-12-01, a picture): tabs Today /
// Due Soon / Recurring / Assets / Liabilities / All with counts, the
// "done / total Today" ring and the side list (All Tasks / One-Time /
// Recurring / Asset Tasks / Liability Tasks), and one row per item — check,
// icon, title, "Kind • detail", status badge, repeat mark, chevron. Driven
// through the real page against a stubbed API: every tab, every filter, every
// tick (a task, a routine), the editor's Delete and Skip, and the
// quick add, with the writes each one sends.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, within, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
const toasts: Array<{ title?: string; description?: string }> = [];
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: any) => { toasts.push(t); } }), toast: (t: any) => { toasts.push(t); } }));

import TasksPage from "../client/src/pages/tasks";
import { queryClient, BROWSER_TIMEZONE } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";
import { getUserToday, addDays } from "../shared/timezone";
import { __resetHabitQueueForTests } from "../client/src/lib/habit-checkin-queue";

const SELF = "11111111-1111-4111-8111-111111111111";
const CAR = "33333333-3333-4333-8333-333333333333";
const BILL = "44444444-4444-4444-8444-444444444444";
const base = { tags: [], notes: "", documents: [], linkedProfiles: [], createdAt: "2026-01-09T20:42:00Z", updatedAt: "2026-01-09T20:42:00Z" };
const PROFILES = [
  { ...base, id: SELF, name: "Robin", type: "self", fields: {}, parentProfileId: null },
  { ...base, id: CAR, name: "2021 Honda CR-V", type: "vehicle", fields: {}, parentProfileId: SELF },
  { ...base, id: BILL, name: "Verizon", type: "subscription", fields: {}, parentProfileId: SELF },
];
const today = getUserToday(BROWSER_TIMEZONE);
const nowIso = () => new Date().toISOString();
const t = (id: string, title: string, o: Record<string, unknown> = {}) => ({
  id, title, status: "todo", priority: "medium", linkedProfiles: [SELF], tags: [],
  createdAt: "2026-01-09T20:51:17Z", updatedAt: "2026-01-09T20:51:40Z", ...o,
});

let tasks: any[];
let habits: any[];
let trash: any[] = [];
let writes: { method: string; url: string; body: any }[];
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  queryClient.clear();
  setFilterEveryone();
  __resetHabitQueueForTests();
  writes = [];
  trash = [];
  toasts.length = 0;
  window.location.hash = "#/tasks";
  tasks = [
    t("phone", "Pay Phone Bill", { dueDate: today, tags: ["recur:monthly"], linkedProfiles: [BILL] }),
    t("gym", "Gym Workout", { status: "done", dueDate: today, completedAt: nowIso(), updatedAt: nowIso() }),
    t("oil", "Change Oil", { dueDate: addDays(today, 3), tags: ["recur:every-6-months"], linkedProfiles: [CAR] }),
    t("lawn", "Lawn Mowing", { dueDate: today, tags: ["recur:every-2-weeks", "rdone:1"] }),
    t("report", "Submit Monthly Report", { dueDate: addDays(today, 3) }),
    t("later", "Book flights", { dueDate: addDays(today, 30) }),
    t("old", "Old chore", { status: "done", dueDate: addDays(today, -10), completedAt: "2026-01-01T10:00:00Z", updatedAt: "2026-01-01T10:00:00Z" }),
  ];
  habits = [{ id: "water", name: "Drink Water (2x)", frequency: "daily", targetPerDay: 2, checkins: [{ id: "c1", date: today }], linkedProfiles: [], createdAt: "2026-01-01" }];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const p = url.split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    const body = init?.body ? JSON.parse(init.body) : null;
    // A delete keeps its query: "?series=1" is what deletes a routine whole.
    if (method !== "GET") writes.push({ method, url: method === "DELETE" ? url : p, body });
    if (method === "PATCH" && /^\/api\/tasks\/[^/]+$/.test(p)) {
      const row = tasks.find(x => x.id === p.split("/")[3])!;
      Object.assign(row, body, body?.status === "done" ? { completedAt: nowIso() } : {});
      // What the storage layer does when a routine's date is done.
      if (body?.status === "done" && row.id === "lawn") {
        tasks.push({ ...row, id: "lawn-2", status: "todo", completedAt: null, dueDate: addDays(today, 14), tags: ["recur:every-2-weeks", "rdone:2"], createdAt: nowIso() });
      }
      return json(row);
    }
    if (method === "POST" && /\/api\/habits\/[^/]+\/checkin$/.test(p)) {
      const h = habits.find(x => x.id === p.split("/")[3]);
      h.checkins.push({ id: `c${h.checkins.length + 1}`, date: today });
      return json(h);
    }
    if (method === "POST" && /\/api\/tasks\/[^/]+\/occurrence$/.test(p)) return json({ ok: true });
    if (method === "DELETE") {
      // What the server does (routineSeriesIds): ?series=1 removes every row
      // of the routine — same title and owners, repeating.
      const row = tasks.find(x => x.id === p.split("/")[3]);
      const key = (t: any) => `${String(t.title).toLowerCase()}|${(t.linkedProfiles || []).slice().sort().join(",")}`;
      const ids = url.includes("series=1") && row
        ? [row.id, ...tasks.filter(t => t.id !== row.id && (t.tags || []).some((g: string) => g.startsWith("recur:")) && key(t) === key(row)).map(t => t.id)]
        : [p.split("/")[3]];
      trash.push(...tasks.filter(t => ids.includes(t.id)));
      tasks = tasks.filter(x => !ids.includes(x.id));
      return json({ success: true, deletedIds: ids });
    }
    if (method === "PATCH" && /\/api\/tasks\/[^/]+\/restore$/.test(p)) {
      const id = p.split("/")[3];
      const row = trash.find(t => t.id === id);
      if (row) { tasks.push(row); trash = trash.filter(t => t.id !== id); }
      return json(row ?? {});
    }
    if (method === "POST" && p === "/api/tasks") { const row = { id: "new-1", ...body, linkedProfiles: body.linkedProfiles ?? [], createdAt: nowIso(), updatedAt: nowIso() }; tasks.push(row); return json(row); }
    if (p === "/api/profiles" || p === "/api/profiles/lite") return json(PROFILES);
    if (p === "/api/tasks") return json(tasks);
    if (p === "/api/habits") return json(habits);
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setFilterEveryone(); });

async function renderTasks() {
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={(() => ["/tasks", () => {}]) as any}><TasksPage /></Router>
    </QueryClientProvider>,
  );
  const page = await screen.findByTestId("page-tasks");
  await within(page).findByTestId("tasks-board");
  // Profiles arrive on their own request.
  await waitFor(() => expect(within(page).getByTestId("text-task-kind-phone").textContent).toBe("Liability • Monthly"));
  return page;
}
const rows = (page: HTMLElement) =>
  Array.from(within(page).getByTestId("tasks-board-rows").querySelectorAll("[data-record-id]")).map(el => el.getAttribute("data-record-id"));
const tab = (page: HTMLElement, key: string) => within(page).getByTestId(`tasks-tab-${key}`);

describe("the board", () => {
  it("opens on Today: the agenda (tasks only — a habit is not a task), the ring and the counts", async () => {
    const page = await renderTasks();
    expect(tab(page, "today").getAttribute("aria-selected")).toBe("true");
    // Today is the one task day (shared/task-day): due today, then done today
    // — each under its own heading. The coming week is Due Soon's, not
    // Today's (owner, 2026-12-02: "Upcoming … displayed separately"). The
    // account HAS a habit due today ("Drink Water"): it is not on the Tasks
    // page (owner, 2026-12-02: "tasks are not habits").
    expect(rows(page)).toEqual(["lawn", "phone", "gym"]);
    expect(within(page).getByTestId("tasks-section-label-today").textContent).toBe("Due today · 2");
    expect(within(page).getByTestId("tasks-section-label-doneToday").textContent).toBe("Done today · 1");
    expect(within(page).queryByTestId("card-habit-water")).toBeNull();
    expect(page.textContent).not.toContain("Drink Water");
    // The ring is today only: gym (done), lawn and the phone bill (today).
    expect(within(page).getByTestId("tasks-ring-value").textContent).toBe("1 of 3");
    expect(within(page).getByTestId("tasks-progress-title").textContent).toBe("1 of 3 done today");
    expect(within(page).getByTestId("tasks-progress-line").textContent).toBe("Keep it up! 2 tasks left today.");
    // The four count tiles of the owner's design.
    expect(within(page).getAllByRole("tab").map(t => t.getAttribute("data-testid"))).toEqual(["tasks-tab-today", "tasks-tab-soon", "tasks-tab-recurring", "tasks-tab-assets"]);
    // Today is what is LEFT today — the dashboard's "Left".
    for (const [k, n] of [["today", 2], ["soon", 2], ["recurring", 3], ["assets", 1]] as const) {
      expect(within(page).getByTestId(`tasks-tab-count-${k}`).textContent).toBe(String(n));
    }
  });

  it("each row says what it is, as in the design", async () => {
    const page = await renderTasks();
    const kind = (id: string) => within(page).getByTestId(`text-task-kind-${id}`).textContent;
    expect(within(page).getByTestId("task-badge-gym").textContent).toContain("Completed");
    fireEvent.click(tab(page, "today")); // the open tile again: every open task
    expect(kind("phone")).toBe("Liability • Monthly");
    expect(kind("oil")).toBe("Asset • Vehicle");
    expect(kind("lawn")).toBe("Recurring • Every 2 weeks");
    expect(kind("report")).toBe("One-Time");
    expect(within(page).getByTestId("task-badge-phone").textContent).toBe("Today");
    expect(within(page).getByTestId("task-badge-oil").textContent).toBe("Due in 3 days");
    expect(within(page).getByTestId("badge-task-recurrence-lawn")).toBeTruthy();
    expect(within(page).queryByTestId("badge-task-recurrence-report")).toBeNull();
  });

  it("the tiles, the filters, the categories, the find box and the sort cut the rows; browsing writes nothing (Rule 3)", async () => {
    const page = await renderTasks();
    fireEvent.click(tab(page, "soon"));
    expect(rows(page)).toEqual(["oil", "report"]);
    fireEvent.click(tab(page, "recurring"));
    expect(rows(page)).toEqual(["lawn", "phone", "oil"]);
    fireEvent.click(tab(page, "assets"));
    expect(rows(page)).toEqual(["oil"]);
    // Tapping the open tile again shows every open task.
    fireEvent.click(tab(page, "assets"));
    expect(within(page).getByTestId("tasks-showing-all")).toBeTruthy();
    expect(rows(page)).toEqual(["lawn", "phone", "oil", "report", "later"]);
    fireEvent.click(within(page).getByTestId("tasks-show-done"));
    expect(rows(page)).toContain("old");
    fireEvent.click(tab(page, "today"));
    fireEvent.click(within(page).getByTestId("tasks-kind-onetime"));
    expect(rows(page)).toEqual(["gym"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-recurring"));
    expect(rows(page)).toEqual(["lawn", "phone"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-asset"));
    expect(rows(page)).toEqual([]);
    // Completed: every done task, newest first, whatever tile is open.
    fireEvent.click(within(page).getByTestId("tasks-kind-completed"));
    expect(rows(page)).toEqual(["gym", "old"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-all"));
    fireEvent.click(tab(page, "today")); // every open task
    // Categories come from what a task is tied to: the car is Vehicle, the
    // phone bill is Bills, a chore about the house is Household, the rest Personal.
    fireEvent.click(within(page).getByTestId("tasks-category-Vehicle"));
    expect(rows(page)).toEqual(["oil"]);
    fireEvent.click(within(page).getByTestId("tasks-category-all"));
    fireEvent.click(within(page).getByTestId("tasks-category-menu"));
    fireEvent.click(within(page).getByTestId("tasks-category-option-Bills"));
    expect(rows(page)).toEqual(["phone"]);
    fireEvent.click(within(page).getByTestId("tasks-category-all"));
    // Find: typing in the box filters as you go.
    fireEvent.change(within(page).getByTestId("input-quick-task"), { target: { value: "lawn" } });
    expect(rows(page)).toEqual(["lawn"]);
    fireEvent.change(within(page).getByTestId("input-quick-task"), { target: { value: "" } });
    // Sort by name.
    fireEvent.click(within(page).getByTestId("tasks-sort"));
    fireEvent.click(within(page).getByTestId("tasks-sort-name"));
    expect(rows(page)).toEqual(["later", "oil", "lawn", "phone", "report", "gym", "old"]); // "Show completed" is still on
    expect(writes).toEqual([]);
  });
});

describe("ticking", () => {
  it("a one-time task: one PATCH, and the row stays, struck through and Completed", async () => {
    const page = await renderTasks();
    fireEvent.click(tab(page, "soon"));
    fireEvent.click(within(page).getByTestId("checkbox-task-report"));
    await waitFor(() => expect(writes).toEqual([{ method: "PATCH", url: "/api/tasks/report", body: { status: "done" } }]));
    await waitFor(() => expect(within(page).getByTestId("task-badge-report").textContent).toContain("Completed"));
    expect(within(page).getByTestId("card-task-report").getAttribute("data-done")).toBe("true");
    await waitFor(() => expect(toasts.map(x => x.title)).toContain('"Submit Monthly Report" completed'));
    // Ticking it again reopens it.
    fireEvent.click(within(page).getByTestId("checkbox-task-report"));
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "PATCH", url: "/api/tasks/report", body: { status: "todo" } }));
  });

  it("a routine: the tick counts for today, says the next date, and today's row stays Completed beside it", async () => {
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("checkbox-task-lawn"));
    await waitFor(() => expect(toasts.map(x => x.title)).toContain(`Lawn Mowing: done for today. Next: ${new Date(`${addDays(today, 14)}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}.`));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/tasks/lawn", body: { status: "done" } }]);
    // Each occurrence has its own state (owner, 2026-12-02): today's date is
    // Completed and names the next; the next date is NOT on Today (it is not
    // due today) — it is its own open row, with its own date, where upcoming
    // occurrences are listed.
    await waitFor(() => expect(rows(page)).toEqual(["phone", "gym", "lawn"]));
    expect(within(page).getByTestId("text-task-kind-lawn").textContent).toMatch(/next /);
    fireEvent.click(tab(page, "recurring"));
    await waitFor(() => expect(rows(page)).toEqual(["phone", "oil", "lawn-2", "lawn"]));
    expect(within(page).getByTestId("task-badge-lawn").textContent).toContain("Completed");
    expect(within(page).getByTestId("card-task-lawn-2").getAttribute("data-done")).toBeNull();
  });

  it("a refused second tick (ROUTINE_JUST_COMPLETED) says nothing more was done and puts the row back", async () => {
    const real = globalThis.fetch as any;
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "PATCH") return json({ error: "Lawn Mowing was just marked done. The next one is Tue, Dec 15; it was not marked done.", code: "ROUTINE_JUST_COMPLETED" }, 409);
      return real(input, init);
    }));
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("checkbox-task-lawn"));
    await waitFor(() => expect(toasts.map(x => x.title).join("|")).toMatch(/it was not marked done/));
    await waitFor(() => expect(within(page).getByTestId("card-task-lawn").getAttribute("data-done")).toBeNull());
  });

  it("a bill's reminder: the task only, and the bill is offered (no payment is recorded — A1)", async () => {
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("checkbox-task-phone"));
    await waitFor(() => expect(toasts.some(x => /record the payment/.test(String(x.description)))).toBe(true));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/tasks/phone", body: { status: "done" } }]);
  });

  it("taps on several rows in a row each land at once, while the first saves are still on their way", async () => {
    // Owner, 2026-12-01: "responsive to the touch every time when I mark it
    // complete". A save in the air for one row must not swallow a tap on the
    // next, and a refetch started meanwhile must not flick a row back.
    const real = globalThis.fetch as any;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "PATCH") await gate;
      return real(input, init);
    }));
    const page = await renderTasks();
    fireEvent.click(tab(page, "today")); // every open task
    for (const id of ["report", "oil", "phone"]) fireEvent.click(within(page).getByTestId(`checkbox-task-${id}`));
    // Every row shows its tick before any save has answered.
    for (const id of ["report", "oil", "phone"]) {
      expect(within(page).getByTestId(`card-task-${id}`).getAttribute("data-done")).toBe("true");
      expect(within(page).getByTestId(`checkbox-task-${id}`).getAttribute("aria-checked")).toBe("true");
    }
    // A second tap on a row whose save is in the air is not a second save.
    fireEvent.click(within(page).getByTestId("checkbox-task-report"));
    release();
    await waitFor(() => expect(writes.map(w => w.url).sort()).toEqual(["/api/tasks/oil", "/api/tasks/phone", "/api/tasks/report"]));
    expect(writes.every(w => w.body?.status === "done")).toBe(true);
    await waitFor(() => { for (const id of ["report", "oil", "phone"]) expect(within(page).getByTestId(`card-task-${id}`).getAttribute("data-done")).toBe("true"); });
  });

  it("the check is a finger-sized target (44 px) that reports its state", async () => {
    const page = await renderTasks();
    const box = within(page).getByTestId("checkbox-task-phone");
    expect(box.getAttribute("role")).toBe("checkbox");
    expect(box.className).toMatch(/\bh-11\b/);
    expect(box.className).toMatch(/\bw-11\b/);
    expect(box.className).toMatch(/touch-manipulation/);
    expect(box.hasAttribute("disabled")).toBe(false);
  });

});

describe("delete from the row (owner, 2026-12-02)", () => {
  it("every card has a delete button; delete takes two taps, and Undo brings it back", async () => {
    const page = await renderTasks();
    fireEvent.click(tab(page, "today")); // every open task
    for (const id of rows(page)) expect(within(page).getByTestId(`task-delete-${id}`)).toBeTruthy();
    const del = within(page).getByTestId("task-delete-report");
    expect(del.className).toMatch(/\bh-11\b/);
    fireEvent.click(del);
    // The first tap only asks (Rule 8).
    expect(writes).toEqual([]);
    expect(within(page).getByTestId("task-delete-report").getAttribute("data-armed")).toBe("true");
    fireEvent.click(within(page).getByTestId("task-delete-report"));
    await waitFor(() => expect(writes).toEqual([{ method: "DELETE", url: "/api/tasks/report", body: null }]));
    await waitFor(() => expect(rows(page)).not.toContain("report"));
    // Undo puts it back.
    const undo = toasts.find(t => /deleted/.test(String(t.title)));
    undo.action.props.onClick();
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "PATCH", url: "/api/tasks/report/restore", body: null }));
    await waitFor(() => expect(rows(page)).toContain("report"));
  });

  it("a repeating task is deleted whole: its done dates and its next date all go", async () => {
    const lawn = tasks.find(t => t.id === "lawn");
    tasks.push({ ...lawn, id: "lawn-old", status: "done", dueDate: addDays(today, -14), completedAt: "2026-01-01T10:00:00Z" });
    tasks.push({ ...lawn, id: "lawn-next", status: "todo", dueDate: addDays(today, 14) });
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("task-delete-lawn"));
    fireEvent.click(within(page).getByTestId("task-delete-lawn"));
    await waitFor(() => expect(writes).toEqual([{ method: "DELETE", url: "/api/tasks/lawn?series=1", body: null }]));
    await waitFor(() => expect(tasks.map(t => t.id).filter(id => id.startsWith("lawn"))).toEqual([]));
    fireEvent.click(tab(page, "today")); // the open tile again: every open task
    await waitFor(() => expect(rows(page).filter(id => id!.startsWith("lawn"))).toEqual([]));
    expect(toasts.some(t => /all 3 of its dates/.test(String(t.description)))).toBe(true);
    // A one-time task with the same name is not part of it.
    expect(tasks.map(t => t.id)).toContain("report");
  });

  it("a failed delete puts the row back and says so", async () => {
    const real = globalThis.fetch as any;
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "DELETE") return json({ error: "boom" }, 500);
      return real(input, init);
    }));
    const page = await renderTasks();
    fireEvent.click(tab(page, "soon"));
    fireEvent.click(within(page).getByTestId("task-delete-oil"));
    fireEvent.click(within(page).getByTestId("task-delete-oil"));
    await waitFor(() => expect(toasts.some(t => /Couldn't delete "Change Oil"/.test(String(t.title)))).toBe(true));
    await waitFor(() => expect(rows(page)).toContain("oil"));
  });
});

describe("opening a task", () => {
  it("the chevron opens the editor, which can Skip one date of a routine and Delete (asking first)", async () => {
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("task-open-lawn"));
    const dlg = await screen.findByTestId("dialog-edit-task");
    expect((within(dlg).getByTestId("input-task-title") as HTMLInputElement).value).toBe("Lawn Mowing");
    fireEvent.click(within(dlg).getByTestId("button-skip-task-lawn"));
    await waitFor(() => expect(writes).toEqual([{ method: "POST", url: "/api/tasks/lawn/occurrence", body: { action: "skip", date: today } }]));

    fireEvent.click(tab(page, "soon"));
    fireEvent.click(within(page).getByTestId("task-edit-trigger-report"));
    const dlg2 = await screen.findByTestId("dialog-edit-task");
    fireEvent.click(within(dlg2).getByTestId("button-delete-task-report"));
    await screen.findByTestId("alert-delete-task-report");
    expect(writes.filter(w => w.method === "DELETE")).toEqual([]);
    fireEvent.click(screen.getByTestId("button-confirm-delete-task"));
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "DELETE", url: "/api/tasks/report", body: null }));
  });

  it("the editor's Delete of a repeating task deletes it whole (every date)", async () => {
    tasks.push({ ...tasks.find(t => t.id === "lawn"), id: "lawn-old", status: "done", dueDate: addDays(today, -14), completedAt: "2026-01-01T10:00:00Z" });
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("task-open-lawn"));
    const dlg = await screen.findByTestId("dialog-edit-task");
    fireEvent.click(within(dlg).getByTestId("button-delete-task-lawn"));
    expect((await screen.findByTestId("alert-delete-task-lawn")).textContent).toMatch(/every date/);
    fireEvent.click(screen.getByTestId("button-confirm-delete-task"));
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "DELETE", url: "/api/tasks/lawn?series=1", body: null }));
    await waitFor(() => expect(tasks.map(t => t.id)).not.toContain("lawn-old"));
  });

  it("a new task can be made a routine in the editor", async () => {
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("button-new-task"));
    const dlg = await screen.findByTestId("dialog-create-task");
    fireEvent.change(within(dlg).getByTestId("input-task-title"), { target: { value: "Water the plants" } });
    fireEvent.change(within(dlg).getByTestId("input-task-due-date"), { target: { value: addDays(today, 1) } });
    expect(within(dlg).getByTestId("select-task-repeat")).toBeTruthy();
  });
});

describe("the quick add (I want to…)", () => {
  it("Enter files a task, reading a date out of the words; it shows under Due Soon (it is not due today)", async () => {
    const page = await renderTasks();
    const box = within(page).getByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Call the plumber tomorrow" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].body.title).toBe("Call the plumber");
    expect(writes[0].body.dueDate).toBe(addDays(today, 1));
    await waitFor(() => expect(box.value).toBe(""));
    fireEvent.click(tab(page, "soon"));
    await waitFor(() => expect(rows(page)).toContain("new-1"));
  });

  it("a failed save puts what was typed back in the box", async () => {
    const real = globalThis.fetch as any;
    vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
      if (String(init?.method || "").toUpperCase() === "POST") return json({ error: "Server busy" }, 500);
      return real(input, init);
    }));
    const page = await renderTasks();
    const box = within(page).getByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Buy stamps" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("Buy stamps"));
    expect(toasts.map(x => x.title)).toContain("Couldn't add the task");
  });
});
