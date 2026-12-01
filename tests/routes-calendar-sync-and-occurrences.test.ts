// Calendar and bill-occurrence routes that no test drove (docs/WORKFLOW_MATRIX.md):
//
//   POST /api/calendar/sync          POST /api/calendar/export/:id
//   GET  /api/calendar/status        GET  /api/calendar/sync-status
//   GET  /api/date-rules/:system/:id
//   POST /api/obligation-occurrences/:occId/status
//
// The real routes over the real in-memory storage. Google Calendar is reached
// through the `external-tool` command; that one command is stood in here (a
// recorder that answers or fails as the test says), nothing else of
// child_process is touched.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promisify } from "util";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { fakeStorage } from "./helpers/autopay-storage";
import { generateSchedule } from "../shared/liability-schedule";
import { getUserToday } from "../shared/timezone";

const tool = vi.hoisted(() => ({ run: null as any as (params: any) => Promise<string>, calls: [] as any[] }));
vi.mock("child_process", async (original) => {
  const real = await original<typeof import("child_process")>();
  const execFile: any = (...args: any[]) => (real.execFile as any)(...args);
  // routes.ts calls promisify(execFile): this is the promisified form.
  execFile[promisify.custom] = async (cmd: string, args: string[], opts: any) => {
    if (cmd !== "external-tool") return (promisify(real.execFile) as any)(cmd, args, opts);
    const params = JSON.parse(args[1]);
    tool.calls.push(params);
    return { stdout: await tool.run(params), stderr: "" };
  };
  return { ...real, default: { ...real, execFile }, execFile };
});

const TZ = "America/Los_Angeles";
let h: MemHarness;
let errSpy: ReturnType<typeof vi.spyOn>;
const notInstalled = () => Promise.reject(Object.assign(new Error("spawn external-tool ENOENT"), { code: "ENOENT" }));
const timedOut = () => Promise.reject(Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" }));

beforeEach(() => {
  tool.calls.length = 0;
  tool.run = notInstalled;
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => { await h?.close(); errSpy.mockRestore(); });

const event = (over: Record<string, any> = {}) => ({
  title: "Dentist", date: "2026-12-01", time: "6:00 AM", category: "health", recurrence: "none",
  source: "manual", linkedProfiles: [], linkedDocuments: [], tags: [], ...over,
});

describe("POST /api/calendar/sync", () => {
  it("with Google Calendar unreachable it answers 502, imports nothing and records no sync", async () => {
    h = await startMemHarness();
    const r = await h.api("POST", "/api/calendar/sync", {});
    expect(r.status).toBe(502);
    expect(typeof r.data.error).toBe("string");
    expect(r.data.imported).toBeUndefined();
    expect(await h.mem.getEvents()).toEqual([]);
    expect(await h.mem.getPreference("gcal_last_sync")).toBeNull();
  });

  it("a timeout is 504, and nothing is imported", async () => {
    h = await startMemHarness();
    tool.run = timedOut;
    const r = await h.api("POST", "/api/calendar/sync", {});
    expect(r.status).toBe(504);
    expect(await h.mem.getEvents()).toEqual([]);
    expect(await h.mem.getPreference("gcal_last_sync")).toBeNull();
  });

  it("imports each Google event once, on the user's calendar day, and skips one Portol already has", async () => {
    h = await startMemHarness();
    await h.mem.createEvent(event({ title: "Team standup", date: "2026-12-02", time: "9:00 AM", category: "work" }));
    const gcal = {
      calendar_event_list: { events: [
        // 03:30 UTC on Dec 2 is 7:30 PM on Dec 1 in Los Angeles.
        { event_id: "g-1", title: "Dinner with Sam", start: "2026-12-02T03:30:00Z", end: "2026-12-02T05:00:00Z", is_all_day: false, location: "Luca" },
        { event_id: "g-2", title: "Flight to Lisbon", start: "2026-12-10T08:00:00Z", end: "2026-12-11T08:00:00Z", is_all_day: true },
        { event_id: "g-3", title: "Team standup", start: "2026-12-02T17:00:00Z", end: "2026-12-02T17:15:00Z", is_all_day: false },
      ] },
    };
    tool.run = async () => JSON.stringify(gcal);

    const r = await h.api("POST", "/api/calendar/sync", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ imported: 2, total: 3, importedEvents: ["Dinner with Sam", "Flight to Lisbon"] });
    expect(tool.calls[0]).toMatchObject({ source_id: "gcal", tool_name: "search_calendar" });

    const events: any[] = await h.mem.getEvents();
    expect(events).toHaveLength(3); // the standup was already there
    const dinner = events.find((e) => e.title === "Dinner with Sam");
    expect(dinner).toMatchObject({ date: "2026-12-01", time: "7:30 PM", endTime: "9:00 PM", allDay: false, location: "Luca", category: "social", source: "external", tags: ["google-calendar"] });
    const flight = events.find((e) => e.title === "Flight to Lisbon");
    expect(flight).toMatchObject({ date: "2026-12-10", allDay: true, category: "travel", source: "external", tags: ["google-calendar"] });
    expect(flight.time).toBeUndefined();
    // Each imported row remembers its Google id; the sync time is recorded.
    expect(await h.mem.getPreference(`gcal_map_${dinner.id}`)).toBe("g-1");
    expect(await h.mem.getPreference(`gcal_map_${flight.id}`)).toBe("g-2");
    expect(typeof (await h.mem.getPreference("gcal_last_sync"))).toBe("string");

    // The same answer from Google a second time adds nothing.
    const again = await h.api("POST", "/api/calendar/sync", {});
    expect(again.status).toBe(200);
    expect(again.data.imported).toBe(0);
    expect(await h.mem.getEvents()).toHaveLength(3);
  });

  it("an empty Google calendar imports nothing and says so", async () => {
    h = await startMemHarness();
    tool.run = async () => JSON.stringify({ calendar_event_list: { events: [] } });
    const r = await h.api("POST", "/api/calendar/sync", {});
    expect(r.status).toBe(200);
    expect(r.data.imported).toBe(0);
    expect(await h.mem.getEvents()).toEqual([]);
  });
});

describe("POST /api/calendar/export/:id", () => {
  it("an event that does not exist is 404 and Google is never called", async () => {
    h = await startMemHarness();
    tool.run = async () => "{}";
    const r = await h.api("POST", "/api/calendar/export/not-an-event", {});
    expect(r.status).toBe(404);
    expect(tool.calls).toEqual([]);
  });

  it("sends the event at the user's wall-clock time and marks it exported", async () => {
    h = await startMemHarness();
    const ev = await h.mem.createEvent(event({ description: "Cleaning", location: "12 Main St" }));
    const late = await h.mem.createEvent(event({ title: "Night shift", date: "2026-12-05", time: "11:00 PM" }));
    tool.run = async () => JSON.stringify({ ok: true });

    const r = await h.api("POST", `/api/calendar/export/${ev.id}`, {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ exported: true, title: "Dentist", result: { ok: true } });
    const action = tool.calls[0].arguments.create_actions[0];
    expect(tool.calls[0]).toMatchObject({ source_id: "gcal", tool_name: "update_calendar" });
    // 6:00 AM in Los Angeles on Dec 1 (PST) is 14:00 UTC; no end time means one hour.
    expect(action).toMatchObject({ action: "create", title: "Dentist", description: "Cleaning", location: "12 Main St", start_date_time: "2026-12-01T14:00:00.000Z", end_date_time: "2026-12-01T15:00:00.000Z" });
    expect((await h.mem.getEvent(ev.id)).source).toBe("external");

    // An 11 PM start ends at midnight, a real instant on the next day.
    await h.api("POST", `/api/calendar/export/${late.id}`, {});
    const lateAction = tool.calls[1].arguments.create_actions[0];
    expect(lateAction.start_date_time).toBe("2026-12-06T07:00:00.000Z");
    expect(lateAction.end_date_time).toBe("2026-12-06T08:00:00.000Z");
  });

  it("an answer that is unreadable or reports a failure is a failed export: 502, and the event is not marked", async () => {
    h = await startMemHarness();
    const ev = await h.mem.createEvent(event());
    for (const answer of ["", "<html>Bad gateway</html>", "[]", JSON.stringify({ error: "insufficient permissions" }), JSON.stringify({ ok: false }), JSON.stringify({ errors: [{ message: "quota" }] })]) {
      tool.run = async () => answer;
      const r = await h.api("POST", `/api/calendar/export/${ev.id}`, {});
      expect(r.status, answer).toBe(502);
      expect(r.data.exported, answer).toBeUndefined();
      expect((await h.mem.getEvent(ev.id)).source, answer).toBe("manual");
    }
  });

  it("when Google Calendar cannot be reached the export fails and the event is not marked exported", async () => {
    h = await startMemHarness();
    const ev = await h.mem.createEvent(event());
    const failed = await h.api("POST", `/api/calendar/export/${ev.id}`, {});
    expect(failed.status).toBe(500);
    expect(failed.data.exported).toBeUndefined();
    tool.run = timedOut;
    const slow = await h.api("POST", `/api/calendar/export/${ev.id}`, {});
    expect(slow.status).toBe(504);
    expect(slow.data.exported).toBeUndefined();
    expect((await h.mem.getEvent(ev.id)).source).toBe("manual");
  });
});

describe("GET /api/calendar/status and /api/calendar/sync-status", () => {
  it("say 'not connected' (and no last sync) until a Google account is linked, and count what was imported", async () => {
    h = await startMemHarness();
    await h.mem.createEvent(event());
    await h.mem.createEvent(event({ title: "Imported", tags: ["google-calendar"], source: "external" }));
    await h.mem.setPreference("gcal_last_sync", "2026-11-29T10:00:00.000Z");

    const status = await h.api("GET", "/api/calendar/status");
    expect(status.status).toBe(200);
    expect(status.data).toEqual({ connected: false, lastSync: null, importedCount: 1, totalEvents: 2 });
    const sync = await h.api("GET", "/api/calendar/sync-status");
    expect(sync.data).toEqual({ connected: false, lastSync: null, importedCount: 1 });

    await h.mem.setPreference("gcal_refresh_token", "placeholder");
    expect((await h.api("GET", "/api/calendar/status")).data).toEqual({ connected: true, lastSync: "2026-11-29T10:00:00.000Z", importedCount: 1, totalEvents: 2 });
    expect((await h.api("GET", "/api/calendar/sync-status")).data).toEqual({ connected: true, lastSync: "2026-11-29T10:00:00.000Z", importedCount: 1 });
    // The token itself never leaves the server.
    expect(JSON.stringify((await h.api("GET", "/api/calendar/status")).data)).not.toContain("placeholder");
  });

  it("a failed read is an error, not 'nothing imported' (Rule 7)", async () => {
    h = await startMemHarness((mem) => { mem.getEvents = async () => { throw new Error("events unreachable"); }; });
    for (const path of ["/api/calendar/status", "/api/calendar/sync-status"]) {
      const r = await h.api("GET", path);
      expect(r.status, path).toBe(500);
      expect(r.data.importedCount, path).toBeUndefined();
      expect(r.data.connected, path).toBeUndefined();
    }
  });
});

describe("GET /api/date-rules/:system/:id", () => {
  it("derives a task's rule from its due date; an undated task has none and says why", async () => {
    h = await startMemHarness();
    const dated = await h.mem.createTask({ title: "Renew passport", dueDate: "2026-12-20", priority: "medium", linkedProfiles: [], tags: [] });
    const undated = await h.mem.createTask({ title: "Someday", priority: "low", linkedProfiles: [], tags: [] });

    const r = await h.api("GET", `/api/date-rules/task/${dated.id}`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ system: "task", id: dated.id });
    expect(r.data.rules).toHaveLength(1);
    expect(JSON.stringify(r.data.rules[0])).toContain("2026-12-20");
    expect(JSON.stringify(r.data.rules[0])).toContain("Renew passport");

    const none = await h.api("GET", `/api/date-rules/task/${undated.id}`);
    expect(none.data).toEqual({ system: "task", id: undated.id, rules: [], reason: "record carries no actionable date" });
    // Reading derived rules stores nothing.
    expect((await h.mem.getTasks()).map((t: any) => t.id).sort()).toEqual([dated.id, undated.id].sort());
  });

  it("a record that does not exist, and a kind that never owns a date, answer with no rules and the reason", async () => {
    h = await startMemHarness();
    const missing = await h.api("GET", "/api/date-rules/task/not-a-task");
    expect(missing.status).toBe(200);
    expect(missing.data).toEqual({ system: "task", id: "not-a-task", rules: [], reason: "record not found" });
    const journal = await h.api("GET", "/api/date-rules/Journal/j-1");
    expect(journal.data.system).toBe("journal");
    expect(journal.data.rules).toEqual([]);
    expect(journal.data.reason).toMatch(/never own a Date Rule/);
  });
});

// ── The calendar's Done / Skip shim ─────────────────────────────────────────
// MemStorage has no payment ledger, so the pay pipeline's storage surface is
// the Auto Pay suites' double (tests/helpers/autopay-storage.ts), bound to the
// same routes; the schedule read is the storage's own rule over those rows.
describe("POST /api/obligation-occurrences/:occId/status", () => {
  const today = getUserToday(TZ);
  let store: ReturnType<typeof fakeStorage>;
  const bootBills = async () => {
    store = fakeStorage([
      { id: "me", type: "self", name: "Me", fields: {} },
      { id: "bill-phone", name: "Verizon Wireless", type: "liability", type_key: "phone_plan", parentProfileId: "me",
        fields: { amount: 85, frequency: "monthly", dueDate: today, firstPaymentDate: today } },
      { id: "car", name: "Honda", type: "vehicle", fields: { currentValue: 9000 } },
    ]);
    h = await startMemHarness((mem) => {
      for (const k of Object.keys(Object.getOwnPropertyDescriptors(store))) {
        if (typeof (Object.getOwnPropertyDescriptor(store, k) as any).value === "function") mem[k] = (store as any)[k];
      }
      mem.getLiabilitySchedule = async (id: string) => {
        const p = await store.getProfile(id);
        if (!p || p.type !== "liability") return null;
        return { id: p.id, name: p.name, occurrences: generateSchedule({ id: p.id, fields: p.fields || {} }, [], { todayISO: today }), payments: await store.getLiabilityPayments(id) };
      };
      mem.skipOccurrence = async (id: string, date: string) => {
        const p = await store.getProfile(id);
        if (!p || p.type !== "liability") return null;
        return store.updateOccurrenceOverride(id, date, { status: "skipped", paymentId: null });
      };
    });
  };
  const stamp = async () => ((await store.getProfile("bill-phone")).fields.occurrences || {})[today];

  it("done records one payment and one expense for that date, and a repeat adds nothing", async () => {
    await bootBills();
    const r = await h.api("POST", `/api/obligation-occurrences/bill-phone:${today}/status`, { status: "done" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.id).toBe("bill-phone");
    expect(store.payments).toHaveLength(1);
    expect(store.payments[0]).toMatchObject({ liabilityProfileId: "bill-phone", amount: 85 });
    expect(store.expenses).toHaveLength(1);
    expect(store.expenses[0].amount).toBe(85);
    expect((await stamp()).status).toBe("paid");

    const again = await h.api("POST", `/api/obligation-occurrences/bill-phone:${today}/status`, { status: "done" });
    expect(again.status).toBe(200);
    expect(store.payments).toHaveLength(1);
    expect(store.expenses).toHaveLength(1);
  });

  it("done with an amount records that amount", async () => {
    await bootBills();
    const r = await h.api("POST", `/api/obligation-occurrences/bill-phone:${today}/status`, { status: "done", actualAmount: 91.5 });
    expect(r.status).toBe(200);
    expect(store.payments.map((p: any) => p.amount)).toEqual([91.5]);
    expect(store.expenses.map((e: any) => e.amount)).toEqual([91.5]);
  });

  it("skipped marks that one date and moves no money", async () => {
    await bootBills();
    const r = await h.api("POST", `/api/obligation-occurrences/bill-phone:${today}/status`, { status: "skipped" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect((await stamp()).status).toBe("skipped");
    expect(store.payments).toEqual([]);
    expect(store.expenses).toEqual([]);
    // The bill's own schedule is untouched: skipping is a mark on one date.
    expect((await store.getProfile("bill-phone")).fields).toMatchObject({ amount: 85, frequency: "monthly", dueDate: today });
  });

  it("pending and late change nothing", async () => {
    await bootBills();
    const before = JSON.stringify(await store.getProfile("bill-phone"));
    for (const status of ["pending", "late"]) {
      const r = await h.api("POST", `/api/obligation-occurrences/bill-phone:${today}/status`, { status });
      expect(r.status, status).toBe(200);
      expect(r.data.id, status).toBe("bill-phone");
    }
    expect(JSON.stringify(await store.getProfile("bill-phone"))).toBe(before);
    expect(store.payments).toEqual([]);
    expect(store.expenses).toEqual([]);
  });

  it("refuses an unknown status or a malformed occurrence id, and writes nothing", async () => {
    await bootBills();
    const before = JSON.stringify(await store.getProfile("bill-phone"));
    const cases: Array<[string, any]> = [
      [`bill-phone:${today}`, { status: "paid" }],
      [`bill-phone:${today}`, {}],
      ["bill-phone", { status: "done" }],
      ["bill-phone:not-a-date", { status: "done" }],
      ["bill-phone:2026-13-45", { status: "skipped" }],
    ];
    for (const [occ, body] of cases) {
      const r = await h.api("POST", `/api/obligation-occurrences/${encodeURIComponent(occ)}/status`, body);
      expect(r.status, `${occ} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(JSON.stringify(await store.getProfile("bill-phone"))).toBe(before);
    expect(store.payments).toEqual([]);
    expect(store.expenses).toEqual([]);
  });

  it("a bill that does not exist, or a record that is not a bill, is 404 for every status", async () => {
    await bootBills();
    const carBefore = JSON.stringify(await store.getProfile("car"));
    for (const id of ["no-such-bill", "car"]) {
      for (const status of ["done", "skipped", "pending"]) {
        const r = await h.api("POST", `/api/obligation-occurrences/${id}:${today}/status`, { status });
        expect(r.status, `${id} ${status}`).toBe(404);
      }
    }
    expect(JSON.stringify(await store.getProfile("car"))).toBe(carBefore);
    expect(store.payments).toEqual([]);
    expect(store.expenses).toEqual([]);
  });
});
