// Custom AI Modes, over a mocked model (owner request 2026-11-27).
//
// What is pinned here:
//  - What a mode may read is the STORED mode's access, enforced where the
//    prompt is built: a source that is off is not in the prompt at all, and
//    nothing the client sends can widen it. Journal text reaches a mode only
//    when the person switched it on.
//  - The builder only fills in the approved schema: unknown parts are dropped,
//    the journal is never switched on, and an unusable answer falls back to
//    the fixed rules.
//  - Chat writes only the mode's own memory row; analysis writes nothing and
//    drops any item that names a source that was not sent.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { AI_MODES_PREF, MODE_TEMPLATES, modeFromTemplate, serializeAiModes, type AiMode } from "../shared/ai-modes";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

type Row = Record<string, any>;
const SELF = { id: "p-self", name: "Sam Rivera", type: "self", fields: { occupation: "Nurse", ssn: "123-45-6789" } };
const db: { profiles: Row[]; journal: Row[]; tasks: Row[]; expenses: Row[]; trackers: Row[]; notifications: Row[]; prefs: Record<string, string>; writes: string[]; prefWrites: string[] } =
  { profiles: [], journal: [], tasks: [], expenses: [], trackers: [], notifications: [], prefs: {}, writes: [], prefWrites: [] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => db.profiles,
    getJournalEntries: async () => db.journal,
    getArtifacts: async () => [],
    getTasks: async () => db.tasks,
    getEvents: async () => [],
    getExpenses: async () => db.expenses,
    getObligations: async () => [],
    getGoals: async () => [],
    getHabits: async () => [],
    getDocuments: async () => [],
    getPreference: async (key: string) => db.prefs[key] ?? null,
    getTrackers: async () => db.trackers,
    // The account's per-domain data versions (what a kept analysis is compared with).
    getDataVersions: async () => { if (versionsFail) throw new Error("version lookup failed"); return versionsNow; },
    createUserNotification: async (n: Row) => { db.notifications.push(n); return { id: "n1", ...n }; },
    setPreference: async (key: string, value: string) => { db.prefWrites.push(key); db.prefs[key] = value; },
    acquireUserLock: async () => true,
    releaseUserLock: async () => undefined,
  };
  return { storage: new Proxy(impl, { get: (t, p: string) => (p in t ? t[p] : async () => { db.writes.push(p); return []; }) }) };
});

let versionsNow: Record<string, number> = {};
let versionsFail = false;
let modelReply = "";
let modelCalls: Row[] = [];
/** When set, the reply depends on the request (which model was asked). */
let modelReplyBy: ((req: Row) => string) | null = null;
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async (req: Row) => { modelCalls.push(req); return { content: [{ type: "text", text: modelReplyBy ? modelReplyBy(req) : modelReply }], stop_reason: "end_turn" }; } };
  },
}));

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const sentTo = (call: Row) => `${call.system ?? ""}\n${(call.messages || []).map((m: Row) => m.content).join("\n")}`;
const store = (modes: AiMode[]) => { db.prefs[AI_MODES_PREF] = serializeAiModes(modes); };
const coach = (access: AiMode["access"]) => ({ ...modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date()), access });
const ok = <T extends { ok: boolean }>(r: T) => { expect(r.ok, JSON.stringify(r)).toBe(true); return r as Extract<T, { ok: true }>; };

let modes: typeof import("../server/ai-modes");
beforeEach(async () => {
  db.profiles = [SELF]; db.prefs = {}; db.writes = []; db.prefWrites = []; db.trackers = []; db.notifications = [];
  db.journal = [{ id: "j1", date: daysAgo(1), mood: "low", title: "", content: "SECRETJOURNALWORD about work.", tags: [], linkedProfiles: [], createdAt: `${daysAgo(1)}T08:00:00Z` }];
  db.tasks = [{ id: "t1", title: "Book the dentist", status: "todo", dueDate: daysAgo(-3) }];
  db.expenses = [{ id: "e1", amount: 42.5, category: "groceries", description: "MARKETRECEIPT", date: daysAgo(2) }];
  modelReply = "An answer."; modelCalls = []; modelReplyBy = null;
  versionsNow = { tasks: 10, expenses: 4, journal: 2 }; versionsFail = false;
  modes = await import("../server/ai-modes");
});

describe("what a mode reads is the stored mode's switch", () => {
  it("only its sources are in the prompt; the journal, money and SSN are not", async () => {
    store([coach(["profile", "tasks"])]);
    const r = ok(await modes.modeChat({ modeId: "life-coach", messages: [{ role: "user", content: "What should I do first?" }] }));
    expect(r.read).toEqual(["profile", "tasks"]);
    const sent = sentTo(modelCalls[0]);
    expect(sent).toContain("Book the dentist");
    expect(sent).toContain("Nurse");
    expect(sent).not.toContain("123-45-6789");
    expect(sent).not.toContain("SECRETJOURNALWORD");
    expect(sent).not.toContain("MARKETRECEIPT");
    // It is told who it is and the rules that do not bend.
    expect(sent).toContain('"Life Coach"');
    expect(sent).toMatch(/never guess or invent/i);
  });

  it("the journal is read only when the person switched it on", async () => {
    store([coach(["journal"])]);
    ok(await modes.modeChat({ modeId: "life-coach", messages: [{ role: "user", content: "How have I been?" }] }));
    expect(sentTo(modelCalls[0])).toContain("SECRETJOURNALWORD");
  });

  it("nothing the client sends widens what is read", async () => {
    store([coach(["tasks"])]);
    ok(await modes.modeChat({ modeId: "life-coach", access: ["journal", "finance"], messages: [{ role: "user", content: "hi" }] } as any));
    const sent = sentTo(modelCalls[0]);
    expect(sent).not.toContain("SECRETJOURNALWORD");
    expect(sent).not.toContain("MARKETRECEIPT");
  });

  it("chat writes only the mode's own memory row", async () => {
    store([coach(["tasks"])]);
    db.prefWrites = [];
    modelReply = "Start with the dentist.\nREMEMBER: [\"Sam wants to get on top of appointments\"]";
    const r = ok(await modes.modeChat({ modeId: "life-coach", messages: [{ role: "user", content: "I keep putting off appointments" }] }));
    expect(r.answer).toBe("Start with the dentist.");
    expect(r.remembered).toEqual(["Sam wants to get on top of appointments"]);
    expect(db.prefWrites).toEqual(["ai_memory:mode-life-coach"]);
    expect(db.writes.filter((m) => /^(create|update|delete|save|log|set|insert)/i.test(m))).toEqual([]);
  });

  it("with remembering off, nothing at all is written", async () => {
    store([{ ...coach(["tasks"]), remember: false }]);
    db.prefWrites = [];
    ok(await modes.modeChat({ modeId: "life-coach", messages: [{ role: "user", content: "hi" }] }));
    expect(db.prefWrites).toEqual([]);
  });
});

describe("analysis is grounded, and keeps only its own answer", () => {
  it("an item naming a source that was not sent is dropped", async () => {
    store([coach(["tasks", "finance"])]);
    db.prefWrites = [];
    modelReply = JSON.stringify({ items: [
      { title: "Groceries lead", detail: "Most spending was groceries.", sources: ["finance"] },
      { title: "From your journal", detail: "You wrote about work.", sources: ["journal"] },
    ] });
    const r = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns" }));
    expect(r.items.map((i) => i.title)).toEqual(["Groceries lead"]);
    expect(r.read).toEqual(["tasks", "finance"]);
    // Owner, 2026-11-29: an analysis page fills itself, so its answer is kept —
    // in the mode's own digest row and nowhere else (it wrote nothing before).
    expect(db.prefWrites).toEqual(["ai_mode_digest:life-coach"]);
    expect(db.writes).toEqual([]);
  });

  it("opening the tab again within a day answers from the kept run: the model is not asked", async () => {
    store([coach(["tasks"])]);
    modelReply = JSON.stringify({ items: [{ kind: "win", title: "Dentist is booked in", detail: "It is on your list for this week.", sources: ["tasks"] }, { kind: "made-up", title: "Second", detail: "Also on the list.", sources: ["tasks"] }] });
    const t0 = new Date("2026-11-29T10:00:00Z");
    const first = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: t0 }));
    expect(first.kept).toBe(false);
    expect(first.items.map((i) => i.kind)).toEqual(["win", "pattern"]);
    expect(modelCalls).toHaveLength(1);
    const again = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: new Date("2026-11-29T21:00:00Z") }));
    expect(again.kept).toBe(true);
    expect(again.at).toBe(t0.toISOString());
    expect(again.items).toEqual(first.items);
    expect(modelCalls).toHaveLength(1);
    // A day later, opening the page still answers at once from the kept run —
    // marked stale — and the model is asked only by the refresh the screen
    // then sends (owner, 2026-11-29: "Reading your records…" for 13–19 s).
    const dayLater = new Date("2026-11-30T10:00:01Z");
    const next = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: dayLater }));
    expect(next.kept).toBe(true);
    expect(next.stale).toBe(true);
    expect(next.at).toBe(t0.toISOString());
    expect(modelCalls).toHaveLength(1);
    const fresh = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", force: true, now: dayLater }));
    expect(fresh.kept).toBe(false);
    expect(fresh.stale).toBeUndefined();
    expect(fresh.at).toBe(dayLater.toISOString());
    expect(modelCalls).toHaveLength(2);
    // A kept answer under a day old is not stale.
    expect(ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: new Date(dayLater.getTime() + 3_600_000) })).stale).toBeUndefined();
  });

  it("an analysis page is the small request: a fast model and a short answer", async () => {
    store([coach(["tasks"])]);
    modelReply = JSON.stringify({ items: [{ title: "One", detail: "A finding.", sources: ["tasks"] }] });
    ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns" }));
    const call = modelCalls[modelCalls.length - 1] as any;
    expect(String(call.model)).toMatch(/haiku/);
    expect(call.max_tokens).toBeLessThanOrEqual(1400);
  });

  it("Refresh asks now — but never twice within half a minute, however often it is pressed", async () => {
    store([coach(["tasks"])]);
    modelReply = JSON.stringify({ items: [{ title: "One", detail: "A finding.", sources: ["tasks"] }] });
    const t0 = new Date("2026-11-29T10:00:00Z");
    ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: t0 }));
    for (let i = 1; i <= 20; i++) ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", force: true, now: new Date(t0.getTime() + i * 1000) }));
    expect(modelCalls).toHaveLength(1);
    const later = ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", force: true, now: new Date(t0.getTime() + 31_000) }));
    expect(later.kept).toBe(false);
    expect(modelCalls).toHaveLength(2);
  });

  it("a changed question is not answered with the old answer", async () => {
    const m = coach(["tasks"]);
    store([m]);
    modelReply = JSON.stringify({ items: [{ title: "Old", detail: "About the old question.", sources: ["tasks"] }] });
    const t0 = new Date("2026-11-29T10:00:00Z");
    ok(await modes.modeInsights({ modeId: m.id, tabId: "patterns", now: t0 }));
    store([{ ...m, tabs: m.tabs.map((t) => (t.id === "patterns" ? { ...t, focus: "A different question entirely?" } : t)) }]);
    modelReply = JSON.stringify({ items: [{ title: "New", detail: "About the new question.", sources: ["tasks"] }] });
    const r = ok(await modes.modeInsights({ modeId: m.id, tabId: "patterns", now: new Date(t0.getTime() + 60_000) }));
    expect(r.kept).toBe(false);
    expect(r.items[0].title).toBe("New");
  });

  it("with no model, a kept answer is still shown; with none kept it says so plainly", async () => {
    store([coach(["tasks"])]);
    modelReply = JSON.stringify({ items: [{ title: "One", detail: "A finding.", sources: ["tasks"] }] });
    const t0 = new Date("2026-11-29T10:00:00Z");
    ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: t0 }));
    const key = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(ok(await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now: new Date(t0.getTime() + 3_600_000) })).kept).toBe(true);
      expect(await modes.modeInsights({ modeId: "life-coach", tabId: "growth", now: t0 })).toMatchObject({ ok: false, status: 503 });
    } finally { process.env.ANTHROPIC_API_KEY = key; }
  });

  it("a mode with nothing to read says so instead of asking the model", async () => {
    store([coach([])]);
    const r = await modes.modeInsights({ modeId: "life-coach", tabId: "patterns" });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(modelCalls).toHaveLength(0);
  });
});

describe("the builder fills in the approved schema only", () => {
  it("unknown parts are dropped and the journal is never switched on", async () => {
    modelReply = "Here you go:\n```json\n" + JSON.stringify({
      name: "Sleep Lab", icon: "moon", color: "blue", tagline: "Sleep and recovery", personality: "calm", instructions: "Help me sleep better.",
      access: ["health", "journal", "passwords"], suggestJournal: true,
      tabs: [{ title: "Nights", kind: "insights", focus: "How did I sleep?" }, { title: "Evil", kind: "iframe", src: "https://x" }, { title: "Chat", kind: "chat" }],
      prompts: ["How did I sleep this week?"],
    }) + "\n```";
    const r = ok(await modes.generateMode("An AI that helps me sleep better"));
    expect(r.by).toBe("ai");
    expect(r.suggestJournal).toBe(true);
    expect(r.mode.access).toEqual(["health"]);
    expect(r.mode.tabs.map((t) => t.kind)).toEqual(["insights", "chat"]);
    expect(JSON.stringify(r.mode)).not.toContain("https://x");
    expect(db.prefWrites).toEqual([]);
  });

  it("an unusable answer falls back to the fixed rules — the builder always answers", async () => {
    modelReply = "I can't do JSON today.";
    const r = ok(await modes.generateMode("An AI that manages my business and projects"));
    expect(r).toMatchObject({ by: "rules" });
    expect(r.mode.name).toBe("Business Manager");
  });

  it("a revision cannot switch the journal on, and keeps the id, date and pin", async () => {
    const m = { ...coach(["tasks"]), pinned: true };
    store([m]);
    modelReply = JSON.stringify({ ...m, id: "evil", name: "Coach+", access: ["tasks", "journal"], pinned: false });
    const r = ok(await modes.reviseMode("life-coach", "rename it and read my journal"));
    expect(r.mode).toMatchObject({ id: "life-coach", name: "Coach+", pinned: true, createdAt: m.createdAt });
    expect(r.mode.access).toEqual(["tasks"]);
    expect(db.prefWrites).toEqual([]);
  });
});

describe("check-ins run on their own, and only when due", () => {
  it("a due check-in keeps its answer in the mode's digest and sends one notification; the next run is not due", async () => {
    store([{ ...coach(["tasks"]), checkins: [{ id: "checkin-patterns", tabId: "patterns", freq: "weekly", enabled: true }] }]);
    db.prefWrites = [];
    modelReply = JSON.stringify({ items: [{ title: "The dentist keeps slipping", detail: "It has been open for a while.", sources: ["tasks"] }] });
    const now = new Date();
    expect(await modes.runDueCheckins({ now })).toEqual({ ran: 1, failed: 0 });
    expect(db.prefWrites).toEqual(["ai_mode_digest:life-coach"]);
    expect(db.notifications).toEqual([expect.objectContaining({ title: "Life Coach: Patterns", message: "The dentist keeps slipping", entityType: "ai_mode", entityId: "life-coach" })]);
    const digest = await modes.readDigest("life-coach");
    expect(digest.runs.patterns.items[0].title).toBe("The dentist keeps slipping");
    // A day later a weekly check-in is not due: no model call, no write.
    const calls = modelCalls.length;
    expect(await modes.runDueCheckins({ now: new Date(now.getTime() + 86_400_000) })).toEqual({ ran: 0, failed: 0 });
    expect(modelCalls.length).toBe(calls);
    expect(db.writes.filter((m) => /^(create|update|delete|save|log|set|insert)/i.test(m))).toEqual([]);
  });

  it("a switched-off check-in never runs", async () => {
    store([{ ...coach(["tasks"]), checkins: [{ id: "checkin-patterns", tabId: "patterns", freq: "daily", enabled: false }] }]);
    expect(await modes.runDueCheckins()).toEqual({ ran: 0, failed: 0 });
    expect(modelCalls).toHaveLength(0);
  });
});

describe("the builder's graphs are grounded in the person's trackers", () => {
  it("the model sees tracker names and fields only — never a reading — and a graph over a tracker they lack is dropped", async () => {
    db.trackers = [{ id: "t1", name: "Running", fields: [{ name: "miles", type: "number" }], entries: [{ id: "e", timestamp: new Date().toISOString(), values: { miles: 4.2, note: "PRIVATENOTE" } }], linkedProfiles: [] }];
    modelReply = JSON.stringify({
      name: "Run Coach", icon: "dumbbell", color: "orange", access: ["health"],
      tabs: [{ title: "Graphs", kind: "charts", graphs: [
        { title: "Miles", kind: "metric", source: { kind: "tracker", key: "running", field: "miles" }, calc: "total", display: "bar" },
        { title: "Swims", kind: "metric", source: { kind: "tracker", key: "Swimming" }, display: "bar" },
      ] }, { title: "Chat", kind: "chat" }],
    });
    const r = ok(await modes.generateMode("coach my running"));
    const sent = sentTo(modelCalls[0]);
    expect(sent).toContain("- Running: miles");
    expect(sent).not.toContain("4.2");
    expect(sent).not.toContain("PRIVATENOTE");
    const graphs = r.mode.tabs.find((t) => t.kind === "charts")!.graphs!;
    expect(graphs.map((g) => g.title)).toEqual(["Miles"]);
    expect(graphs[0].source).toMatchObject({ kind: "tracker", key: "Running", field: "miles" });
  });
});

describe("a wish about the mode, said in its own conversation (owner, 2026-11-29)", () => {
  it("comes back as a proposal beside the reply; the stored mode is not written", async () => {
    const m = coach(["tasks"]);
    store([m]);
    const before = db.prefs[AI_MODES_PREF];
    modelReply = "Got it. Tap Apply and I'll stay direct.";
    const out = ok(await modes.modeChat({ modeId: m.id, messages: [{ role: "user", content: "Be more direct with me" }] }));
    expect(out.proposal).toBeTruthy();
    expect(out.proposal!.mode.id).toBe(m.id);
    expect(out.proposal!.mode.personality.toLowerCase()).toContain("be more direct");
    expect(out.proposal!.changes.some((c) => c.startsWith("Personality:"))).toBe(true);
    // Nothing but the mode's own memory row is written: the setup changes only when the person applies it.
    expect(db.prefs[AI_MODES_PREF]).toBe(before);
    expect(db.prefWrites.filter((k) => k === AI_MODES_PREF)).toEqual([]);
    // The reply was written knowing a change is on offer, and is told not to claim it is saved.
    const chatCall = modelCalls[modelCalls.length - 1];
    expect(String(chatCall.system)).toContain("THE USER JUST ASKED TO CHANGE YOU");
    expect(String(chatCall.system)).toContain("Do not say it is saved");
  });

  it("a proposal can never switch the journal on or move the pin", async () => {
    const m = { ...coach(["tasks"]), pinned: true };
    store([m]);
    modelReply = JSON.stringify({ ...m, personality: "Blunt", access: ["tasks", "journal"], pinned: false });
    const out = ok(await modes.modeChat({ modeId: m.id, messages: [{ role: "user", content: "From now on, be more blunt with me" }] }));
    expect(out.proposal!.mode.personality).toBe("Blunt");
    expect(out.proposal!.mode.access).not.toContain("journal");
    expect(out.proposal!.mode.pinned).toBe(true);
  });

  it("ordinary conversation proposes nothing and asks the model once", async () => {
    const m = coach(["tasks"]);
    store([m]);
    const out = ok(await modes.modeChat({ modeId: m.id, messages: [{ role: "user", content: "I've been having trouble staying consistent lately." }] }));
    expect(out.proposal).toBeUndefined();
    expect(modelCalls.length).toBe(1);
    expect(String(modelCalls[0].system)).not.toContain("ASKED TO CHANGE YOU");
  });
});

describe("five modes in the main AI row", () => {
  const many = () => Array.from({ length: 6 }, (_, i) => ({ ...coach(["tasks"]), id: `mode-${i}`, name: `Mode ${i}`, pinned: i < 5 }));

  it("a sixth pin is refused with the reason, and nothing is written", async () => {
    store(many());
    const before = db.prefs[AI_MODES_PREF];
    const out = await modes.updateMode("mode-5", { pinned: true });
    expect(out.ok).toBe(false);
    expect((out as any).status).toBe(409);
    expect((out as any).error ?? (out as any).message).toMatch(/5 modes are already in your main AI row/);
    expect(db.prefs[AI_MODES_PREF]).toBe(before);
  });

  it("unpinning one makes room; changing a mode that is already pinned is never refused", async () => {
    store(many());
    expect(ok(await modes.updateMode("mode-0", { name: "Renamed" })).value.pinned).toBe(true);
    ok(await modes.updateMode("mode-1", { pinned: false }));
    expect(ok(await modes.updateMode("mode-5", { pinned: true })).value.pinned).toBe(true);
  });
});

describe("an analysis follows the records it stands on (owner, 2026-11-29)", () => {
  const t0 = new Date("2026-11-29T10:00:00Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  const reply = (title: string) => JSON.stringify({ items: [{ title, detail: "A finding.", sources: ["tasks"] }] });
  const open = (now: Date) => modes.modeInsights({ modeId: "life-coach", tabId: "patterns", now });
  const refresh = (now: Date) => modes.modeInsights({ modeId: "life-coach", tabId: "patterns", force: true, now });
  /** What the screen does: it shows what opening returns and, when that is marked stale, asks for a new one behind it. */
  const openAsTheScreen = async (now: Date) => { const shown = ok(await open(now)); if (shown.stale) await refresh(now); return shown; };

  it("nothing changed: the kept answer stands all day, and the model is asked once", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    for (const m of [1, 45, 300, 1200]) expect(ok(await open(at(m))).kept).toBe(true);
    expect(modelCalls).toHaveLength(1);
  });

  it("a record it reads changed: worked out again — but not before half an hour has passed", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    versionsNow = { ...versionsNow, tasks: 11 };
    // Ten minutes on, the change is known but the answer is too young to redo.
    expect(ok(await open(at(10))).kept).toBe(true);
    expect(modelCalls).toHaveLength(1);
    modelReply = reply("Second");
    // Half an hour on: opening still answers at once with the kept findings,
    // marked stale (main, 2026-11-29: a page never waits on the model) …
    const shown = ok(await open(at(31)));
    expect(shown).toMatchObject({ kept: true, stale: true });
    expect(shown.items[0].title).toBe("First");
    expect(modelCalls).toHaveLength(1);
    // … and the screen's request behind it works the new one out.
    const redone = ok(await refresh(at(31)));
    expect(redone.kept).toBe(false);
    expect(redone.items[0].title).toBe("Second");
    expect(modelCalls).toHaveLength(2);
    // And it now stands on the new versions: opening again asks nothing.
    const after = ok(await open(at(70)));
    expect(after.kept).toBe(true);
    expect(after.stale).not.toBe(true);
    expect(modelCalls).toHaveLength(2);
  });

  it("a burst of changes costs ONE new analysis, however often the tab is opened", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    for (let i = 1; i <= 25; i++) { versionsNow = { ...versionsNow, tasks: 10 + i }; await openAsTheScreen(at(i)); }
    expect(modelCalls).toHaveLength(1);
    await openAsTheScreen(at(31));
    for (let i = 32; i <= 55; i++) { versionsNow = { ...versionsNow, tasks: 40 + i }; await openAsTheScreen(at(i)); }
    expect(modelCalls).toHaveLength(2);
  });

  it("a change to something this mode does NOT read is no reason to ask again", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    versionsNow = { ...versionsNow, expenses: 99, journal: 50 };
    expect(ok(await open(at(120))).kept).toBe(true);
    expect(modelCalls).toHaveLength(1);
  });

  it("a version lookup that fails says nothing moved: the kept answer is shown, the model is not asked", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    versionsFail = true;
    expect(ok(await open(at(120))).kept).toBe(true);
    expect(modelCalls).toHaveLength(1);
  });

  it("opening the tab never trades findings for an error: a failed redo shows the last answer; Refresh says what failed", async () => {
    store([coach(["tasks"])]);
    modelReply = reply("First");
    ok(await open(t0));
    versionsNow = { ...versionsNow, tasks: 11 };
    modelReply = "not json at all";
    const shown = ok(await open(at(40)));
    expect(shown).toMatchObject({ kept: true, stale: true });
    expect(shown.items[0].title).toBe("First");
    expect(shown.at).toBe(t0.toISOString());
    const refreshed = await modes.modeInsights({ modeId: "life-coach", tabId: "patterns", force: true, now: at(41) });
    expect(refreshed).toMatchObject({ ok: false, status: 502 });
  });
});

// Real model, preview, 2026-11-30: two analysis pages in twenty answered 502 on
// their first opening. The fast model's answer was unusable, and the one retry
// went back to the same model, which answered the same way.
describe("an unusable answer is asked for once more — of the larger model, and never a third time", () => {
  const open = () => modes.modeInsights({ modeId: "life-coach", tabId: "patterns" });
  const good = JSON.stringify({ items: [{ kind: "watch", title: "Dentist is overdue", detail: "It was due last week.", sources: ["tasks"] }] });

  it("the fast model answers in a sentence: the second call goes to another model, and its findings are shown", async () => {
    store([coach(["tasks"])]);
    modelReplyBy = (req) => (modelCalls.length === 1 ? "I could not find anything about that in your records." : good);
    const r = ok(await open());
    expect(r.items.map((i) => i.title)).toEqual(["Dentist is overdue"]);
    expect(modelCalls).toHaveLength(2);
    expect(modelCalls[0].model).not.toBe(modelCalls[1].model);
    expect(modelCalls[1].max_tokens).toBeGreaterThan(modelCalls[0].max_tokens);
  });

  it("a usable first answer costs one call", async () => {
    store([coach(["tasks"])]);
    modelReply = good;
    ok(await open());
    expect(modelCalls).toHaveLength(1);
  });

  it("both unusable: an error with a retry, after exactly two calls — and nothing is kept", async () => {
    store([coach(["tasks"])]);
    modelReply = "Sorry, I am not sure.";
    expect(await open()).toMatchObject({ ok: false, status: 502 });
    expect(modelCalls).toHaveLength(2);
    expect(Object.keys(db.prefs).filter((k) => k.startsWith("ai_mode_digest:"))).toEqual([]);
  });

  it("the model is told what to answer when the records say nothing, and an empty answer is a page with no findings, not an error", async () => {
    store([coach(["tasks"])]);
    modelReply = '{"items":[]}';
    const r = ok(await open());
    expect(r.items).toEqual([]);
    expect(modelCalls).toHaveLength(1);
    expect(sentTo(modelCalls[0])).toContain('answer exactly {"items":[]}');
  });
});
