// The scheduled jobs: who may run them, and what a run really does.
//
// A cron route has no user session — the auth middleware lets /api/cron/*
// through and the handler checks CRON_SECRET itself. So each one is driven
// here through the REAL middleware and the real handler
// (tests/helpers/full-stack.ts): without the secret it must answer 401 having
// listed no account and opened no account's storage; with it, the run does its
// work per account and the summary it answers with is the truth.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import {
  backend, resetBackend, addAccount, bootFullStack, setSupabaseEnv, guardSupabaseFetch, withMethods, fakeCreateClient,
  type FullStack, type Account,
} from "./helpers/full-stack";
import { fakeStorage as payStorage } from "./helpers/autopay-storage";
import { getUserToday } from "../shared/timezone";
import { AI_MODES_PREF, MODE_TEMPLATES, modeFromTemplate, serializeAiModes } from "../shared/ai-modes";

// A SYNCHRONOUS factory: the daily job imports this module from three jobs at
// once, and with an async factory the second and third import raced the first
// and were handed the real client.
const supabase = vi.hoisted(() => ({ createClient: null as null | ((...a: any[]) => any) }));
vi.mock("@supabase/supabase-js", () => ({ createClient: (...a: any[]) => supabase.createClient!(...a) }));
vi.mock("../server/supabase-storage", async (original) => {
  const { FakeSupabaseStorage } = await import("./helpers/full-stack");
  return { ...(await original<any>()), SupabaseStorage: FakeSupabaseStorage };
});
// The model, for the one job that calls it (a mode's check-in).
let modelReply = "";
let modelCalls = 0;
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async () => { modelCalls++; return { content: [{ type: "text", text: modelReply }], stop_reason: "end_turn" }; } };
  },
}));

supabase.createClient = fakeCreateClient;

const SECRET = "test-cron-secret-not-a-real-one";
const restoreEnv = setSupabaseEnv({ CRON_SECRET: SECRET });
const restoreFetch = guardSupabaseFetch();
afterAll(() => { restoreFetch(); restoreEnv(); });
const BEARER = { Authorization: `Bearer ${SECRET}` };

let app: FullStack;
beforeEach(async () => { resetBackend(); modelReply = ""; modelCalls = 0; app = await bootFullStack(); });
afterEach(async () => { await app.close(); });

/** Registers an account the cron will visit (it is in the account list). */
async function visited(opts: Parameters<typeof addAccount>[0] = {}): Promise<Account> {
  const a = await addAccount(opts);
  backend.users.push(a.user);
  return a;
}

/** A storage for the pay pipeline (Auto Pay); what else the cron reads is declared empty by name. */
function billStorage(profiles: any[], extra: Record<string, any> = {}) {
  const pay = payStorage(profiles);
  // A real lock: the pay pipeline fails closed without one (server/user-lock.ts).
  const base = strictDouble(Object.assign(pay, { acquireUserLock: async () => true, releaseUserLock: async () => {} }), { name: "cron-routes bills", empty: ["getLiabilityProfileLinks"], noop: ["cleanupResponseCache", "reopenFinishedRoutines"] /* ignored writes, not what this file asserts: reopenFinishedRoutines is the read-time routine repair */ });
  const counters = { versionBumps: 0 };
  const storage = withMethods(base, {
    getPreference: async () => null,
    getTasks: async () => [],
    bumpDataVersions: async () => { counters.versionBumps++; return { epoch: counters.versionBumps }; },
    bumpDataVersion: async () => { counters.versionBumps++; return counters.versionBumps; },
    ...extra,
  });
  return { storage, pay, counters };
}

const TODAY = getUserToday("America/Los_Angeles");
/** A monthly bill on Auto Pay whose occurrence falls due today. */
const billDueToday = (id: string, name: string, amount: number) => ({
  // Added today with its first occurrence today: without a creation date the
  // owed-cycle rule (currentBillDueDate) may walk back to last month's cycle,
  // and this test failed on every day whose previous cycle was within the
  // 30-day grace (the 1st after a 30-day month, 2026-12-01).
  id, name, type: "liability", type_key: "phone_plan", parentProfileId: "me", createdAt: `${TODAY}T08:00:00.000Z`,
  fields: { amount, frequency: "monthly", dueDate: TODAY, autopay: true, autoPay: true, autoRecordSince: "2020-01-01" },
});

// ── The gate, for every cron route ──────────────────────────────────────────

describe("a cron route runs only for the cron secret", () => {
  // One literal line per door (method beside its path).
  const DOORS: Array<[string, string]> = [
    ["GET", "/api/cron/daily-maintenance"],
    ["GET", "/api/cron/liability-due-scan"],
    ["POST", "/api/cron/liability-due-scan"],
    ["GET", "/api/cron/mode-checkins"],
    ["POST", "/api/cron/mode-checkins"],
    ["GET", "/api/cron/snapshot-net-worth"],
    ["POST", "/api/cron/snapshot-net-worth"],
    ["POST", "/api/cron/weekly-review"],
  ];

  /** Nothing was looked up and nobody's storage was opened. */
  const untouched = (account: Account, snapshots: number[]) => {
    expect(backend.listUsersCalls).toBe(0);
    expect(backend.tableCalls.filter((c) => c.table === "preferences")).toEqual([]);
    expect(backend.scopedFor).toEqual([]);
    expect(snapshots).toEqual([]);
    expect(backend.sweeps).toBe(0);
    expect(account.db.tasks).toEqual([]);
    expect(account.db.expenses).toEqual([]);
  };

  for (const [method, path] of DOORS) {
    describe(`${method} ${path}`, () => {
      let account: Account;
      let snapshots: number[];
      beforeEach(async () => {
        snapshots = [];
        account = await visited({ methods: { takeNetWorthSnapshot: async () => { snapshots.push(1); return [{ profileId: null }]; } } });
      });

      it("no secret: 401, and no account is listed or opened", async () => {
        const r = await app.api(method, path);
        expect(r.status).toBe(401);
        expect(r.data).toEqual({ error: "Unauthorized" });
        untouched(account, snapshots);
      });

      it("a wrong secret, as a header or as ?key=: 401", async () => {
        const header = await app.api(method, path, undefined, { Authorization: "Bearer not-the-secret" });
        expect(header.status).toBe(401);
        const query = await app.api(method, `${path}?key=not-the-secret`);
        expect(query.status).toBe(401);
        // Same length as the secret, one character off.
        const near = await app.api(method, path, undefined, { Authorization: `Bearer ${SECRET.slice(0, -1)}X` });
        expect(near.status).toBe(401);
        untouched(account, snapshots);
      });

      it("a signed-in person's session is not the secret: 401", async () => {
        const r = await app.api(method, path, undefined, account.auth);
        expect(r.status).toBe(401);
        untouched(account, snapshots);
      });

      it("with no CRON_SECRET configured nothing gets in — not an empty key, not the word 'undefined'", async () => {
        const restore = setSupabaseEnv({ CRON_SECRET: undefined });
        try {
          for (const attempt of [
            () => app.api(method, path),
            () => app.api(method, `${path}?key=`),
            () => app.api(method, `${path}?key=undefined`),
            () => app.api(method, path, undefined, { Authorization: "Bearer " }),
            () => app.api(method, path, undefined, { Authorization: "Bearer undefined" }),
            () => app.api(method, path, undefined, BEARER),
          ]) {
            expect((await attempt()).status).toBe(401);
          }
          untouched(account, snapshots);
        } finally { restore(); }
      });

      it("the secret as a Bearer header (what Vercel Cron sends) is let in", async () => {
        const r = await app.api(method, path, undefined, BEARER);
        expect(r.status).toBe(200);
      });
    });
  }
});

// ── GET/POST /api/cron/snapshot-net-worth ───────────────────────────────────

describe("the net-worth snapshot job", () => {
  it("snapshots each account under its own storage and counts the accounts it snapped", async () => {
    const asked: Record<string, string[][]> = { a: [], b: [], c: [] };
    const profiles = [
      { id: "p-self", name: "Me", type: "self", fields: {} },
      { id: "p-car", name: "Car", type: "vehicle", fields: {} },
      { id: "p-loan", name: "Loan", type: "loan", fields: {} },
      { id: "p-pet", name: "Rex", type: "pet", fields: {} },
      { id: "p-doc", name: "Dr. Lee", type: "medical", fields: {} },
    ];
    const a = await visited({ seed: { profiles }, methods: { takeNetWorthSnapshot: async (ids: string[]) => { asked.a.push(ids); return [{ profileId: null, netWorth: 10 }, { profileId: "p-car", netWorth: 5 }]; } } });
    // An account with nothing to snapshot is not counted.
    await visited({ methods: { takeNetWorthSnapshot: async (ids: string[]) => { asked.b.push(ids); return []; } } });
    const c = await visited({ methods: { takeNetWorthSnapshot: async (ids: string[]) => { asked.c.push(ids); return [{ profileId: null, netWorth: 1 }]; } } });

    const r = await app.api("POST", "/api/cron/snapshot-net-worth", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ snapped: 2 });
    // Only what can carry a balance gets its own row: not the pet, not the doctor.
    expect(asked.a).toEqual([["p-self", "p-car", "p-loan"]]);
    expect(asked.b).toHaveLength(1);
    expect(asked.c).toHaveLength(1);
    expect(backend.scopedFor.sort()).toEqual(backend.users.map((u) => u.id).sort());
    // A cron write happens outside any request, so the job itself moves the
    // account's data version — only for accounts it wrote for.
    expect(a.db.bumpDataVersionCalls).toBe(1);
    expect(c.db.bumpDataVersionCalls).toBe(1);
  });

  it("one account failing does not stop the others, and is not counted", async () => {
    await visited({ methods: { takeNetWorthSnapshot: async () => { throw new Error("relation net_worth_snapshots does not exist"); } } });
    await visited({ methods: { takeNetWorthSnapshot: async () => [{ profileId: null, netWorth: 1 }] } });
    const r = await app.api("GET", "/api/cron/snapshot-net-worth", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ snapped: 1 });
  });

  it("?key= works for a run started by hand", async () => {
    await visited({ methods: { takeNetWorthSnapshot: async () => [{ profileId: null, netWorth: 1 }] } });
    const r = await app.api("GET", `/api/cron/snapshot-net-worth?key=${SECRET}`);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ snapped: 1 });
  });

  it("when the account list cannot be read the run is a 500, not 'snapped: 0'", async () => {
    await visited({ methods: { takeNetWorthSnapshot: async () => [{ profileId: null }] } });
    backend.listUsersError = { message: "service role key rejected" };
    const r = await app.api("POST", "/api/cron/snapshot-net-worth", undefined, BEARER);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Cron failed" });
    expect(backend.scopedFor).toEqual([]);
  });
});

// ── GET/POST /api/cron/liability-due-scan ───────────────────────────────────

describe("the bill due scan", () => {
  it("records an Auto Pay bill that is due today — once, however often the job runs (A1)", async () => {
    const mine = billStorage([billDueToday("bill-phone", "Verizon Wireless", 85)]);
    const user = { id: "user-due-1", email: "due1@example.test" };
    backend.users.push(user);
    backend.storages.set(user.id, mine.storage);

    const first = await app.api("POST", "/api/cron/liability-due-scan", undefined, BEARER);
    expect(first.status).toBe(200);
    expect(first.data).toEqual({ autopaid: 1, reminded: 0, retired: 0 });
    expect(mine.pay.payments).toHaveLength(1);
    expect(mine.pay.payments[0]).toMatchObject({ liabilityProfileId: "bill-phone", amount: 85, paymentDate: TODAY });
    // A recurring bill's whole payment is the expense (A4), dated on the due day.
    expect(mine.pay.expenses).toHaveLength(1);
    expect(mine.pay.expenses[0]).toMatchObject({ amount: 85, date: TODAY });
    expect(mine.counters.versionBumps).toBeGreaterThanOrEqual(1);

    // The schedule runs it again (GET, as Vercel does): nothing new.
    const second = await app.api("GET", "/api/cron/liability-due-scan", undefined, BEARER);
    expect(second.status).toBe(200);
    expect(second.data).toEqual({ autopaid: 0, reminded: 0, retired: 0 });
    expect(mine.pay.payments).toHaveLength(1);
    expect(mine.pay.expenses).toHaveLength(1);
  });

  it("pays nothing for a bill that is not on Auto Pay, is paused, or is not due yet — and makes no task of any (A7)", async () => {
    const manual = billDueToday("bill-manual", "Water", 40);
    manual.fields.autopay = false; manual.fields.autoPay = false;
    const paused = { ...billDueToday("bill-paused", "Gym", 30), fields: { ...billDueToday("x", "x", 30).fields, status: "paused", paused: true } };
    const later = billDueToday("bill-later", "Insurance", 120);
    later.fields.dueDate = "2099-01-15";
    const created: any[] = [];
    const mine = billStorage([manual, paused, later], { createTask: async (t: any) => { created.push(t); return { id: "t", ...t }; } });
    const user = { id: "user-due-2", email: "due2@example.test" };
    backend.users.push(user);
    backend.storages.set(user.id, mine.storage);

    const r = await app.api("POST", "/api/cron/liability-due-scan", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ autopaid: 0, reminded: 0, retired: 0 });
    expect(mine.pay.payments).toEqual([]);
    expect(mine.pay.expenses).toEqual([]);
    expect(created).toEqual([]);
  });

  it("each account's bills are paid from its own storage; one account failing does not stop the next", async () => {
    const broken = billStorage([], { getProfiles: async () => { throw new Error("database unavailable"); } });
    const fine = billStorage([billDueToday("bill-net", "Internet", 60)]);
    backend.users.push({ id: "user-due-3", email: "a@example.test" }, { id: "user-due-4", email: "b@example.test" });
    backend.storages.set("user-due-3", broken.storage);
    backend.storages.set("user-due-4", fine.storage);

    const r = await app.api("POST", "/api/cron/liability-due-scan", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ autopaid: 1, reminded: 0, retired: 0 });
    expect(fine.pay.payments).toHaveLength(1);
    expect(broken.pay.payments).toEqual([]);
  });

  it("when the account list cannot be read the scan is a 500, not a clean zero", async () => {
    backend.listUsersError = { message: "service role key rejected" };
    const r = await app.api("GET", "/api/cron/liability-due-scan", undefined, BEARER);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Cron failed" });
  });
});

// ── GET /api/cron/daily-maintenance ─────────────────────────────────────────

describe("the daily maintenance job (the one vercel.json schedules)", () => {
  it("runs the snapshot, the due scan and the task rollover, and reports each", async () => {
    const snapshots: string[][] = [];
    const mine = billStorage([billDueToday("bill-phone", "Verizon Wireless", 85)], {
      takeNetWorthSnapshot: async (ids: string[]) => { snapshots.push(ids); return [{ profileId: null, netWorth: -85 }]; },
      repairRecurringTasks: async (today: string) => { expect(today).toBe(TODAY); return { advanced: 2, ended: 1 }; },
      removeLegacyReminderTasks: async () => 3,
    });
    backend.users.push({ id: "user-daily-1", email: "daily@example.test" });
    backend.storages.set("user-daily-1", mine.storage);

    backend.expiredCacheRows = 7;
    const r = await app.api("GET", "/api/cron/daily-maintenance", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(Object.keys(r.data).sort()).toEqual(["dueScan", "failed", "ok", "snapshot", "swept", "taskRollover"]);
    expect(r.data.ok).toBe(true);
    expect(r.data.failed).toEqual([]);
    expect(r.data.swept).toBe(7);
    expect(backend.sweeps).toBe(1);
    expect(r.data.snapshot).toEqual({ snapped: 1 });
    expect(r.data.dueScan).toEqual({ autopaid: 1, reminded: 0, retired: 0 });
    expect(r.data.taskRollover).toEqual({ advanced: 2, ended: 1, remindersRetired: 3, users: 1 });
    // The work happened, not only the report.
    expect(snapshots).toHaveLength(1);
    expect(mine.pay.payments).toHaveLength(1);
  });

  it("the legacy path the schedule still names runs the same job", async () => {
    const r = await app.api("GET", "/api/cron/fire-due-reminders", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(Object.keys(r.data).sort()).toEqual(["dueScan", "failed", "ok", "snapshot", "swept", "taskRollover"]);
  });

  it("when every part failed the job answers 500 and names them — never a green 200", async () => {
    backend.listUsersError = { message: "service role key rejected" };
    const r = await app.api("GET", "/api/cron/daily-maintenance", undefined, BEARER);
    expect(r.status).toBe(500);
    expect(r.data.ok).toBe(false);
    expect(r.data.failed).toEqual(["snapshot", "dueScan", "taskRollover"]);
    expect(r.data.snapshot).toEqual({ error: "failed" });
    expect(r.data.dueScan).toEqual({ error: "failed" });
    expect(r.data.taskRollover).toEqual({ error: "failed" });
    expect(backend.scopedFor).toEqual([]);
  });
});

// ── POST /api/cron/weekly-review ────────────────────────────────────────────

describe("the weekly review job", () => {
  const reviewing = () => {
    const artifacts: any[] = [];
    return { artifacts, methods: { createArtifact: async (a: any) => { const row = { id: `art-${artifacts.length + 1}`, ...a }; artifacts.push(row); return row; } } };
  };

  it("writes one review document per account, in that account's storage, and names each", async () => {
    const a = reviewing(); const b = reviewing();
    const first = await visited({ methods: a.methods, seed: { expenses: [{ id: "e1", amount: 42, category: "food", description: "Lunch", date: TODAY }] } });
    const second = await visited({ methods: b.methods });

    const r = await app.api("POST", "/api/cron/weekly-review", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data.generated).toBe(2);
    expect(r.data.total).toBe(2);
    expect(r.data.results).toEqual([
      { userId: first.user.id, ok: true, artifactId: "art-1" },
      { userId: second.user.id, ok: true, artifactId: "art-1" },
    ]);
    expect(a.artifacts).toHaveLength(1);
    expect(b.artifacts).toHaveLength(1);
    expect(a.artifacts[0]).toMatchObject({ type: "doc", source: "weekly-review-cron" });
    expect(a.artifacts[0].tags).toEqual(["weekly-review", "auto-generated", "scope:all"]);
    expect(a.artifacts[0].title).toMatch(/^Weekly Review · /);
    // The account's own week is in its own document, and nobody else's.
    expect(a.artifacts[0].content).toContain("$42");
    expect(b.artifacts[0].content).not.toContain("$42");
  });

  it("an account whose review could not be written is reported failed and not counted as generated", async () => {
    const ok = reviewing();
    const broken = await visited({ methods: { createArtifact: async () => { throw new Error("artifacts insert refused"); } } });
    const fine = await visited({ methods: ok.methods });
    const r = await app.api("POST", "/api/cron/weekly-review", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data.generated).toBe(1);
    expect(r.data.total).toBe(2);
    expect(r.data.results).toEqual([
      { userId: broken.user.id, ok: false, error: "artifacts insert refused" },
      { userId: fine.user.id, ok: true, artifactId: "art-1" },
    ]);
  });

  it("when the account list cannot be read the job is a 500, not 'generated: 0'", async () => {
    backend.listUsersError = { message: "service role key rejected" };
    const r = await app.api("POST", "/api/cron/weekly-review", undefined, BEARER);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Cron failed" });
  });
});

// ── GET/POST /api/cron/mode-checkins ────────────────────────────────────────

describe("the AI Mode check-in job", () => {
  const coach = (checkinOn: boolean) => ({
    ...modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date()),
    access: ["tasks"] as any,
    checkins: [{ id: "checkin-patterns", tabId: "patterns", freq: "weekly" as const, enabled: checkinOn }],
  });
  /** An account with stored modes; the job finds it through the preferences table. */
  async function withModes(checkinOn: boolean) {
    const notifications: any[] = [];
    const value = serializeAiModes([coach(checkinOn)]);
    const account = await addAccount({
      seed: { preferences: { [AI_MODES_PREF]: value }, tasks: [{ id: "t1", title: "Book the dentist", status: "todo", dueDate: TODAY }] },
      methods: { createUserNotification: async (n: any) => { notifications.push(n); return { id: "n1", ...n }; } },
    });
    return { account, notifications, row: { user_id: account.user.id, value } };
  }
  const servePreferences = (rows: any[]) => {
    backend.tableAnswer = (call) => call.table === "preferences" ? { data: rows, error: null } : { data: [], error: null };
  };

  it("runs a due check-in: the answer is kept in the mode's digest and one notification is sent (AM7)", async () => {
    const restore = setSupabaseEnv({ CRON_SECRET: SECRET, ANTHROPIC_API_KEY: "test-key-not-used" });
    try {
      const { account, notifications, row } = await withModes(true);
      servePreferences([row]);
      modelReply = JSON.stringify({ items: [{ title: "The dentist keeps slipping", detail: "It has been open for a while.", sources: ["tasks"] }] });

      const r = await app.api("POST", "/api/cron/mode-checkins", undefined, BEARER);
      expect(r.status).toBe(200);
      expect(r.data).toEqual({ users: 1, ran: 1, failed: 0 });
      expect(modelCalls).toBe(1);
      expect(notifications).toEqual([expect.objectContaining({ title: "Life Coach: Patterns", message: "The dentist keeps slipping", entityType: "ai_mode", entityId: "life-coach" })]);
      const digest = JSON.parse(account.db.preferences["ai_mode_digest:life-coach"]);
      expect(digest.runs.patterns.items[0].title).toBe("The dentist keeps slipping");
      // It wrote the AI's own row and nothing the person owns.
      expect(account.db.tasks).toEqual([{ id: "t1", title: "Book the dentist", status: "todo", dueDate: TODAY }]);
      expect(account.db.expenses).toEqual([]);

      // The job asked only for the ai_modes rows.
      const asked = backend.tableCalls.filter((c) => c.table === "preferences");
      expect(asked).toHaveLength(1);
      expect(asked[0].ops.filter((o) => o.op === "eq").map((o) => o.args)).toEqual([["key", "ai_modes"]]);

      // The next run finds a weekly check-in not due: no model call, nothing new.
      const again = await app.api("GET", "/api/cron/mode-checkins", undefined, BEARER);
      expect(again.status).toBe(200);
      expect(again.data).toEqual({ users: 1, ran: 0, failed: 0 });
      expect(modelCalls).toBe(1);
      expect(notifications).toHaveLength(1);
    } finally { restore(); }
  });

  it("an account whose check-ins are all switched off is not visited at all", async () => {
    const restore = setSupabaseEnv({ CRON_SECRET: SECRET, ANTHROPIC_API_KEY: "test-key-not-used" });
    try {
      const { account, notifications, row } = await withModes(false);
      servePreferences([row]);
      const r = await app.api("POST", "/api/cron/mode-checkins", undefined, BEARER);
      expect(r.status).toBe(200);
      expect(r.data).toEqual({ users: 0, ran: 0, failed: 0 });
      expect(backend.scopedFor).toEqual([]);
      expect(modelCalls).toBe(0);
      expect(notifications).toEqual([]);
      expect(Object.keys(account.db.preferences)).toEqual([AI_MODES_PREF]);
    } finally { restore(); }
  });

  it("with no AI model it says nothing ran, and writes nothing", async () => {
    const { account, notifications, row } = await withModes(true);
    servePreferences([row]);
    const r = await app.api("GET", "/api/cron/mode-checkins", undefined, BEARER);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ users: 1, ran: 0, failed: 0 });
    expect(notifications).toEqual([]);
    expect(Object.keys(account.db.preferences)).toEqual([AI_MODES_PREF]);
  });

  it("a model answer that cannot be used is counted as failed, not as run, and notifies nobody", async () => {
    const restore = setSupabaseEnv({ CRON_SECRET: SECRET, ANTHROPIC_API_KEY: "test-key-not-used" });
    try {
      const { notifications, row } = await withModes(true);
      servePreferences([row]);
      modelReply = "I would rather not answer in JSON today.";
      const r = await app.api("POST", "/api/cron/mode-checkins", undefined, BEARER);
      expect(r.status).toBe(200);
      expect(r.data.users).toBe(1);
      expect(r.data.ran).toBe(0);
      expect(r.data.failed).toBe(1);
      expect(notifications).toEqual([]);
    } finally { restore(); }
  });

  it("when the modes cannot be read the job is a 500, not a clean zero", async () => {
    backend.tableAnswer = (call) => call.table === "preferences"
      ? { data: null, error: { message: "permission denied for table preferences" } }
      : { data: [], error: null };
    const r = await app.api("POST", "/api/cron/mode-checkins", undefined, BEARER);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Cron failed" });
  });
});
