// @vitest-environment jsdom
//
// The Tasks page is the owner's board (2026-12-01, a picture): tabs Today /
// Due Soon / Recurring / Assets / Liabilities / All with counts, the
// "done / total Today" ring and the side list (All Tasks / One-Time /
// Recurring / Asset Tasks / Liability Tasks), and one row per item — check,
// icon, title, "Kind • detail", status badge, repeat mark, chevron. Driven
// through the real page against a stubbed API: every tab, every filter, every
// tick (a task, a routine, a habit), the editor's Delete and Skip, and the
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
let writes: { method: string; url: string; body: any }[];
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  queryClient.clear();
  setFilterEveryone();
  __resetHabitQueueForTests();
  writes = [];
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
    if (method !== "GET") writes.push({ method, url: p, body });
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
    if (method === "DELETE") { tasks = tasks.filter(x => x.id !== p.split("/")[3]); return json({ success: true }); }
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
  // Profiles and habits arrive on their own requests.
  await waitFor(() => expect(within(page).getByTestId("text-task-kind-oil").textContent).toBe("Asset • 2021 Honda CR-V"));
  await within(page).findByTestId("card-habit-water");
  return page;
}
const rows = (page: HTMLElement) =>
  Array.from(within(page).getByTestId("tasks-board-rows").querySelectorAll("[data-record-id]")).map(el => el.getAttribute("data-record-id"));
const tab = (page: HTMLElement, key: string) => within(page).getByTestId(`tasks-tab-${key}`);

describe("the board", () => {
  it("opens on Today: the agenda, with today's habit, the ring and the counts", async () => {
    const page = await renderTasks();
    expect(tab(page, "today").getAttribute("aria-selected")).toBe("true");
    // Late and today first (today's habit among them), then the week, then done.
    expect(rows(page)).toEqual(["lawn", "phone", "water", "oil", "report", "gym"]);
    // The ring is today only: gym (done), lawn and the phone bill (today), water (1 of 2).
    expect(within(page).getByTestId("tasks-ring-value").textContent).toBe("1 / 4");
    for (const [k, n] of [["today", 5], ["soon", 2], ["recurring", 3], ["assets", 1], ["liabilities", 1]] as const) {
      expect(within(page).getByTestId(`tasks-tab-count-${k}`).textContent).toBe(String(n));
    }
  });

  it("each row says what it is, as in the design", async () => {
    const page = await renderTasks();
    const kind = (id: string) => within(page).getByTestId(`text-task-kind-${id}`).textContent;
    expect(kind("phone")).toBe("Liability • Monthly");
    expect(kind("oil")).toBe("Asset • 2021 Honda CR-V");
    expect(kind("lawn")).toBe("Recurring • Every 2 weeks");
    expect(kind("report")).toBe("One-Time");
    expect(within(page).getByTestId("text-habit-kind-water").textContent).toBe("Habit • Daily · 2× a day");
    expect(within(page).getByTestId("task-badge-phone").textContent).toBe("Today");
    expect(within(page).getByTestId("task-badge-oil").textContent).toBe("Due in 3 days");
    expect(within(page).getByTestId("task-badge-gym").textContent).toContain("Completed");
    expect(within(page).getByTestId("habit-badge-water").textContent).toBe("1 of 2 today");
    expect(within(page).getByTestId("badge-task-recurrence-lawn")).toBeTruthy();
    expect(within(page).queryByTestId("badge-task-recurrence-report")).toBeNull();
  });

  it("the tabs and the side list cut the rows; browsing writes nothing (Rule 3)", async () => {
    const page = await renderTasks();
    fireEvent.click(tab(page, "soon"));
    expect(rows(page)).toEqual(["oil", "report"]);
    fireEvent.click(tab(page, "recurring"));
    expect(rows(page)).toEqual(["lawn", "phone", "oil"]);
    fireEvent.click(tab(page, "assets"));
    expect(rows(page)).toEqual(["oil"]);
    fireEvent.click(tab(page, "liabilities"));
    expect(rows(page)).toEqual(["phone"]);
    fireEvent.click(tab(page, "all"));
    expect(rows(page)).toEqual(["lawn", "phone", "oil", "report", "later"]);
    fireEvent.click(within(page).getByTestId("tasks-show-done"));
    expect(rows(page)).toContain("old");
    fireEvent.click(tab(page, "today"));
    fireEvent.click(within(page).getByTestId("tasks-kind-onetime"));
    expect(rows(page)).toEqual(["report", "gym"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-recurring"));
    expect(rows(page)).toEqual(["lawn", "phone", "oil"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-asset"));
    expect(rows(page)).toEqual(["oil"]);
    fireEvent.click(within(page).getByTestId("tasks-kind-liability"));
    expect(rows(page)).toEqual(["phone"]);
    expect(writes).toEqual([]);
  });
});

describe("ticking", () => {
  it("a one-time task: one PATCH, and the row stays, struck through and Completed", async () => {
    const page = await renderTasks();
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
    // One row for the routine: today's, Completed, naming the next date —
    // never a second unticked "Lawn Mowing" beside it (2026-12-01).
    expect(rows(page)).not.toContain("lawn-2");
    expect(within(page).getByTestId("text-task-kind-lawn").textContent).toMatch(/next /);
    fireEvent.click(tab(page, "recurring"));
    await waitFor(() => expect(rows(page)).toEqual(["phone", "oil", "lawn"]));
    expect(within(page).getByTestId("task-badge-lawn").textContent).toContain("Completed");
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
    const box = within(page).getByTestId("checkbox-task-report");
    expect(box.getAttribute("role")).toBe("checkbox");
    expect(box.className).toMatch(/\bh-11\b/);
    expect(box.className).toMatch(/\bw-11\b/);
    expect(box.className).toMatch(/touch-manipulation/);
    expect(box.hasAttribute("disabled")).toBe(false);
  });

  it("a habit: one check-in through the habit queue, and the row reads Completed", async () => {
    const page = await renderTasks();
    fireEvent.click(within(page).getByTestId("checkbox-habit-water"));
    await waitFor(() => expect(writes).toEqual([{ method: "POST", url: "/api/habits/water/checkin", body: { date: today } }]));
    await waitFor(() => expect(within(page).getByTestId("habit-badge-water").textContent).toContain("Completed"));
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

    fireEvent.click(within(page).getByTestId("task-edit-trigger-report"));
    const dlg2 = await screen.findByTestId("dialog-edit-task");
    fireEvent.click(within(dlg2).getByTestId("button-delete-task-report"));
    await screen.findByTestId("alert-delete-task-report");
    expect(writes.filter(w => w.method === "DELETE")).toEqual([]);
    fireEvent.click(screen.getByTestId("button-confirm-delete-task"));
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "DELETE", url: "/api/tasks/report", body: null }));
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
  it("Enter files a task, reading a date out of the words; it shows on Today", async () => {
    const page = await renderTasks();
    const box = within(page).getByTestId("input-quick-task") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Call the plumber tomorrow" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].body.title).toBe("Call the plumber");
    expect(writes[0].body.dueDate).toBe(addDays(today, 1));
    await waitFor(() => expect(rows(page)).toContain("new-1"));
    expect(box.value).toBe("");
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
