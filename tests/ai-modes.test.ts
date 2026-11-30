// Custom AI Modes, the pure rules (owner request 2026-11-27; shared/ai-modes.ts).
//
// A mode is a DESCRIPTION built from approved parts. Whatever made it — the
// model, a template, the fixed rules, an imported file — it passes
// `sanitizeAiMode`: unknown parts are dropped (never coerced), there is
// always exactly one Chat tab, and no builder turns the journal on (WA2).
import { describe, it, expect } from "vitest";
import {
  MAX_MODE_TABS, MODE_TEMPLATES, applyModePatch, describeModeChanges, exportModeTemplate, importModeTemplate, inferModeFromText,
  modeFromTemplate, newModeId, parseAiModes, parseModeInsights, reviseModeByRules, sanitizeAiMode, serializeAiModes, type AiMode,
} from "../shared/ai-modes";

const NOW = new Date("2026-11-27T12:00:00Z");
const base = (extra: Record<string, unknown> = {}) => ({
  id: "coach", name: "Coach", icon: "compass", color: "violet", tagline: "t", personality: "p", instructions: "Help me.",
  access: ["tasks"], remember: true, pinned: false,
  tabs: [{ title: "Overview", kind: "overview", widgets: [{ title: "Goals", source: "goals", limit: 3 }] }, { title: "Chat", kind: "chat" }],
  prompts: ["Where do I start?"], ...extra,
});
const mode = (extra: Record<string, unknown> = {}) => sanitizeAiMode(base(extra), { now: NOW, keepJournal: true })!;

describe("sanitizeAiMode: only approved parts", () => {
  it("drops unknown icons, colors, sources, tab kinds and widget sources — never coerced into something plausible", () => {
    const m = sanitizeAiMode(base({
      icon: "<script>", color: "neon", access: ["tasks", "passwords", "finance", "tasks"],
      tabs: [
        { title: "Run code", kind: "html", html: "<img onerror=alert(1)>" },
        { title: "Cards", kind: "widgets", widgets: [{ title: "Bad", source: "sql" }, { title: "Bills", source: "bills", limit: 99 }] },
        { title: "Chat", kind: "chat" },
      ],
    }), { now: NOW })!;
    expect(m.icon).toBe("sparkles");
    expect(m.color).toBe("violet");
    expect(m.access).toEqual(["tasks", "finance"]);
    expect(m.tabs.map((t) => t.kind)).toEqual(["widgets", "chat"]);
    expect(m.tabs[0].widgets).toHaveLength(1);
    expect(m.tabs[0].widgets![0]).toMatchObject({ source: "bills", limit: 8 });
    expect(JSON.stringify(m)).not.toContain("onerror");
  });

  it("always exactly one Chat tab, last; at most eight tabs", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `Tab ${i}`, kind: "insights", focus: "x" }));
    const m = sanitizeAiMode(base({ tabs: [{ title: "Chat", kind: "chat" }, ...many, { title: "Talk", kind: "chat" }] }), { now: NOW })!;
    expect(m.tabs).toHaveLength(MAX_MODE_TABS);
    expect(m.tabs.filter((t) => t.kind === "chat")).toHaveLength(1);
    expect(m.tabs[m.tabs.length - 1].kind).toBe("chat");
    const none = sanitizeAiMode(base({ tabs: [{ title: "Look", kind: "insights" }] }), { now: NOW })!;
    expect(none.tabs.map((t) => t.kind)).toEqual(["insights", "chat"]);
    expect(none.tabs[0].focus).toMatch(/look/i); // an empty focus is filled from the title, never left blank
  });

  it("a mode needs a name and a valid id", () => {
    expect(sanitizeAiMode(base({ name: "" }), { now: NOW })).toBeNull();
    expect(sanitizeAiMode(base({ id: "../etc" }), { now: NOW })).toBeNull();
    expect(sanitizeAiMode("not an object")).toBeNull();
  });

  it("the journal is never turned on by a builder; the person's own switch is kept", () => {
    expect(sanitizeAiMode(base({ access: ["journal", "tasks"] }), { now: NOW, keepJournal: false })!.access).toEqual(["tasks"]);
    expect(sanitizeAiMode(base({ access: ["journal", "tasks"] }), { now: NOW, keepJournal: true })!.access).toEqual(["tasks", "journal"]);
  });
});

describe("the stored row", () => {
  it("round-trips, and an unreadable row is no modes (not a crash)", () => {
    const a = mode(); const b = mode({ id: "money", name: "Money" });
    expect(parseAiModes(serializeAiModes([a, b])).map((m) => m.id)).toEqual(["coach", "money"]);
    expect(parseAiModes("{broken")).toEqual([]);
    expect(parseAiModes(null)).toEqual([]);
    // A duplicate id is kept once.
    expect(parseAiModes(serializeAiModes([a, a]))).toHaveLength(1);
  });

  it("a stored mode keeps the journal switch the person set", () => {
    expect(parseAiModes(serializeAiModes([mode({ access: ["journal"] })]))[0].access).toEqual(["journal"]);
  });

  it("a patch never changes the id or the date it was made", () => {
    const m = mode();
    const next = applyModePatch(m, { id: "other", createdAt: "2000-01-01T00:00:00Z", name: "Better coach", pinned: true }, NOW)!;
    expect(next).toMatchObject({ id: "coach", createdAt: m.createdAt, name: "Better coach", pinned: true });
  });

  it("new ids are unique and readable", () => {
    expect(newModeId([{ id: "life-coach" }], "Life Coach")).toBe("life-coach-2");
    expect(newModeId([], "!!!")).toBe("mode");
  });
});

describe("templates", () => {
  it("every built-in template is a valid five-tab mode that does not read the journal", () => {
    expect(MODE_TEMPLATES.length).toBeGreaterThanOrEqual(10);
    for (const t of MODE_TEMPLATES) {
      const m = modeFromTemplate(t, [], NOW);
      expect(m.tabs, t.key).toHaveLength(5);
      expect(m.tabs[4].kind, t.key).toBe("chat");
      expect(m.access, t.key).not.toContain("journal");
      expect(new Set(m.tabs.map((x) => x.kind)).size, `${t.key}: tabs do different work`).toBeGreaterThan(1);
    }
  });

  it("the owner's examples: each tab set is the one asked for", () => {
    const tabs = (key: string) => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === key)!, [], NOW).tabs.map((t) => t.title);
    expect(tabs("finance")).toEqual(["Overview", "Spending", "Forecasts", "Strategy", "Chat"]);
    expect(tabs("fitness")).toEqual(["Progress", "Workouts", "Recovery", "Plans", "Chat"]);
    expect(tabs("reflection")).toEqual(["Insights", "Emotions", "Patterns", "Journal", "Chat"]);
    expect(tabs("vehicle")).toEqual(["Overview", "Maintenance", "Costs", "Valuation", "Chat"]);
    expect(tabs("life-coach")).toEqual(["Overview", "Patterns", "Goals", "Growth", "Chat"]);
  });
});

describe("a description → a mode, by fixed rules (no model)", () => {
  it("'understand myself emotionally' → reflection; the journal is SUGGESTED, not switched on", () => {
    const p = inferModeFromText("An AI that helps me understand myself emotionally", [], NOW);
    expect(p).toMatchObject({ by: "rules", suggestJournal: true });
    expect(p.mode.name).toBe("Personal Reflection");
    expect(p.mode.access).not.toContain("journal");
    expect(p.mode.instructions).toContain("understand myself emotionally");
  });

  it("business and fitness ideas find their templates", () => {
    expect(inferModeFromText("An AI that manages my business and projects", [], NOW).mode.name).toBe("Business Manager");
    expect(inferModeFromText("An AI that analyzes my fitness", [], NOW).mode.name).toBe("Fitness Coach");
  });

  it("something no template knows still becomes a working mode", () => {
    const p = inferModeFromText("Help me restore antique clocks", [], NOW);
    expect(p.mode.tabs.map((t) => t.kind)).toContain("chat");
    expect(p.mode.tabs).toHaveLength(5);
    expect(p.mode.name.length).toBeGreaterThan(1);
  });
});

describe("changing a mode by talking (fixed rules)", () => {
  const fitness = () => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "fitness")!, [], NOW);

  it("'add a sleep analysis tab and compare my sleep against my workout performance' adds an analysis tab before Chat", () => {
    const next = reviseModeByRules(fitness(), "Add a sleep analysis tab and compare my sleep against my workout performance", NOW)!;
    const added = next.tabs.find((t) => t.title === "Sleep")!;
    expect(added.kind).toBe("insights");
    expect(added.focus).toMatch(/compare my sleep against my workout performance/i);
    expect(next.tabs[next.tabs.length - 1].kind).toBe("chat");
    expect(describeModeChanges(fitness(), next)).toContain("New tab: Sleep");
  });

  it("remove and rename; something it can't read is null (never a guess)", () => {
    const m = fitness();
    expect(reviseModeByRules(m, "remove the Recovery tab", NOW)!.tabs.map((t) => t.title)).not.toContain("Recovery");
    expect(reviseModeByRules(m, "rename it to Coach Kim", NOW)!.name).toBe("Coach Kim");
    expect(reviseModeByRules(m, "make it sing", NOW)).toBeNull();
    // Chat cannot be removed.
    expect(reviseModeByRules(m, "remove the Chat tab", NOW)).toBeNull();
  });
});

describe("sharing a mode shares no private data", () => {
  it("an export carries the setup only; an import is a new mode with the journal off", () => {
    const m = mode({ access: ["journal", "tasks"], pinned: true });
    const file = exportModeTemplate(m);
    const text = JSON.stringify(file);
    expect((file as any).mode.id).toBeUndefined();
    expect(text).not.toContain("createdAt");
    expect(text).not.toContain("pinned");
    expect((file as any).mode.access).toEqual(["tasks"]);
    const back = importModeTemplate(text, [m], NOW)!;
    expect(back.id).toBe("coach-2");
    expect(back.pinned).toBe(false);
    expect(back.access).not.toContain("journal");
    expect(importModeTemplate("not json", [], NOW)).toBeNull();
  });
});

describe("insights are grounded in what was sent", () => {
  it("an item naming a source that was not read, or none, is dropped", () => {
    const raw = JSON.stringify({ items: [
      { title: "Sleep is short", detail: "Six hours on average.", sources: ["health"] },
      { title: "From the journal", detail: "You wrote about stress.", sources: ["journal"] },
      { title: "Floating", detail: "No source at all.", sources: [] },
    ] });
    const items = parseModeInsights(raw, ["health", "tasks"])!;
    expect(items.map((i) => i.title)).toEqual(["Sleep is short"]);
    expect(parseModeInsights("no json here", ["health"])).toBeNull();
  });

  it("a bare list is the same answer without its wrapper; a sentence with brackets in it is not an answer", () => {
    expect(parseModeInsights("[]", ["health"])).toEqual([]);
    expect(parseModeInsights("```json\n[]\n```", ["health"])).toEqual([]);
    const list = JSON.stringify([{ kind: "win", title: "Sleep is steady", detail: "Seven hours most nights.", sources: ["health"] }]);
    expect(parseModeInsights(list, ["health"])!.map((i) => i.title)).toEqual(["Sleep is steady"]);
    expect(parseModeInsights("I looked at your records [health] and found nothing.", ["health"])).toBeNull();
    expect(parseModeInsights('["a","b"]', ["health"])).toBeNull();
    expect(parseModeInsights("[[1],[2]]", ["health"])).toBeNull();
    expect(parseModeInsights('[{"note":"I am not sure what you mean"}]', ["health"])).toBeNull();
  });
});

describe("describeModeChanges", () => {
  it("names what a proposal would change", () => {
    const a = mode() as AiMode;
    const b = applyModePatch(a, { name: "Coach 2", access: ["tasks", "finance"] }, NOW)!;
    expect(describeModeChanges(a, b)).toEqual(["Name: Coach → Coach 2", "Can now read: Money"]);
  });
});

// ── Graphs, log forms, reminders and check-ins (owner, 2026-11-27, second round) ──
import { checkinDue, groundModeGraphs, parseModeDigest, isMoneyLogTab, reminderTask, reminderTaskTag, withBuilderLimits } from "../shared/ai-modes";
import { notificationRoute } from "../client/src/lib/notification-route";

describe("graphs and log forms are approved parts too", () => {
  it("a charts tab keeps valid graphs only; a log tab always has a tracker with fields", () => {
    const m = sanitizeAiMode(base({ tabs: [
      { title: "Trends", kind: "charts", range: "90d", graphs: [
        { title: "Sleep", kind: "metric", source: { kind: "metric", key: "sleep_hours" }, display: "line" },
        { title: "Bogus", kind: "metric", source: { kind: "sql", key: "drop table" } },
      ] },
      { title: "Study", kind: "log", tracker: { name: "Study sessions", fields: [{ key: "minutes", label: "Minutes", type: "number" }, { label: "<b>Notes</b>", type: "html" }] } },
      { title: "Empty log", kind: "log" },
      { title: "Chat", kind: "chat" },
    ] }), { now: NOW })!;
    const charts = m.tabs.find((t) => t.kind === "charts")!;
    expect(charts.range).toBe("90d");
    expect(charts.graphs!.map((g) => g.title)).toEqual(["Sleep"]);
    const log = m.tabs.find((t) => t.title === "Study")!;
    expect(log.tracker!.fields.map((f) => f.type)).toEqual(["number", "number"]); // an unknown type is a number field, never markup
    expect(m.tabs.find((t) => t.title === "Empty log")!.tracker!.fields).toEqual([{ key: "value", label: "Value", type: "number" }]);
  });

  it("a graph over a tracker the person lacks is dropped — unless the mode's own Log tab creates it", () => {
    const m = sanitizeAiMode(base({ tabs: [
      { title: "Graphs", kind: "charts", graphs: [
        { title: "Runs", kind: "metric", source: { kind: "tracker", key: "running" }, display: "bar" },
        { title: "Ghost", kind: "metric", source: { kind: "tracker", key: "Unicorn rides" }, display: "bar" },
        { title: "Study", kind: "metric", source: { kind: "tracker", key: "Study sessions", field: "minutes" }, display: "bar" },
      ] },
      { title: "Log", kind: "log", tracker: { name: "Study sessions", fields: [{ key: "minutes", label: "Minutes" }] } },
    ] }), { now: NOW })!;
    const grounded = groundModeGraphs(m, [{ id: "t1", name: "Running", fields: [{ name: "miles", type: "number" }], entries: [] }]);
    const graphs = grounded.tabs.find((t) => t.kind === "charts")!.graphs!;
    expect(graphs.map((g) => g.title)).toEqual(["Runs", "Study"]);
    expect(graphs[0].source).toMatchObject({ kind: "tracker", key: "Running" }); // the real name, written back
  });

  // Real-model run, 2026-11-30: a debt planner came back with a "Log Payment"
  // form and a bookkeeper with "Log Income" — entries that would sit in a
  // tracker and never reach Finance, a balance or a budget (Rule 1). One
  // description in twenty also came back with three analysis tabs.
  it("the builder's model may not propose a money ledger or a third analysis tab — and nothing else is touched", () => {
    const m = sanitizeAiMode(base({ tabs: [
      { title: "Market Analysis", kind: "insights", focus: "What does my spending say about the market I am in?" },
      { title: "Log Payment", kind: "log", tracker: { name: "Debt payments", fields: [{ key: "amount", label: "Amount", type: "number" }] } },
      { title: "Risks", kind: "insights", focus: "Which of my plans carries the most risk right now?" },
      { title: "Log Income", kind: "log", tracker: { name: "Freelance income", fields: [{ key: "client", label: "Client", type: "text" }] } },
      { title: "Opportunities", kind: "insights", focus: "Where is the best opportunity in what I have on file?" },
      { title: "Log Service", kind: "log", tracker: { name: "Car service", fields: [{ key: "work", label: "Work done", type: "text" }, { key: "cost", label: "Cost", type: "number", unit: "USD" }] } },
      { title: "Graphs", kind: "charts", graphs: [
        { title: "Paid down", kind: "metric", source: { kind: "tracker", key: "Debt payments", field: "amount" }, display: "bar" },
        { title: "Service cost", kind: "metric", source: { kind: "tracker", key: "Car service", field: "cost" }, display: "bar" },
      ] },
    ], checkins: [{ tabId: "opportunities", freq: "weekly" }, { tabId: "risks", freq: "weekly" }] }), { now: NOW })!;
    expect(m.tabs.filter((t) => t.kind === "insights")).toHaveLength(3); // a stored mode keeps what it has
    expect(m.checkins.map((c) => c.tabId).sort()).toEqual(["opportunities", "risks"]);
    const built = groundModeGraphs(withBuilderLimits(m), []);
    expect(built.tabs.map((t) => t.title)).toEqual(["Market Analysis", "Risks", "Log Service", "Graphs", "Chat"]);
    // A form that is not a ledger keeps every field, its dollar one included: the graph over it still has its field.
    expect(built.tabs.find((t) => t.title === "Log Service")!.tracker!.fields.map((f) => f.key)).toEqual(["work", "cost"]);
    expect(built.tabs.find((t) => t.kind === "charts")!.graphs!.map((g) => g.title)).toEqual(["Service cost"]);
    // The check-in on the analysis tab that was taken out goes with it.
    expect(built.checkins.map((c) => c.tabId)).toEqual(["risks"]);
    expect(withBuilderLimits(built)).toBe(built);
  });

  it("only a form NAMED as a money ledger is one: a word that merely sounds like money is not", () => {
    const log = (title: string, name: string, key = "minutes") => ({ kind: "log" as const, title, tracker: { name, fields: [{ key, label: key, type: "number" as const }] } });
    for (const [title, name] of [["Log Payment", "Payments"], ["Income", "Freelance income"], ["Expenses", "Trip expenses"], ["Invoices", "Sent invoices"], ["Log a Trip", "Grocery spending"]]) {
      expect(isMoneyLogTab(log(title, name)), `${title} / ${name}`).toBe(true);
    }
    for (const [title, name, key] of [
      ["Time with Bill", "Visits with Bill"], ["Book Loans", "Loans of books"], ["Sleep Debt", "Sleep debt"], ["Outdoors", "Spending time outdoors"],
      ["Blood Bank", "Plasma deposits"], ["Leave", "Paid leave days"], ["Pool", "Swim", "total"], ["Workout", "Strength", "total"], ["Balance Work", "Balance exercises", "balance"], ["Diet", "Calories", "cost"],
    ]) {
      expect(isMoneyLogTab(log(title, name, key)), `${title} / ${name}`).toBe(false);
    }
    // And such a form is handed back whole.
    const m = sanitizeAiMode(base({ tabs: [log("Workout", "Strength", "total"), log("Sleep Debt", "Sleep debt")] }), { now: NOW })!;
    expect(withBuilderLimits(m)).toBe(m);
  });
});

describe("reminders and check-ins", () => {
  it("a reminder becomes a recurring task tagged to its mode; bad times are dropped", () => {
    const m = sanitizeAiMode(base({ reminders: [{ title: "Weigh in", freq: "weekly", time: "07:30" }, { title: "Late", freq: "hourly", time: "25:00" }, { title: "x" }] }), { now: NOW })!;
    expect(m.reminders).toEqual([{ id: "weigh-in", title: "Weigh in", freq: "weekly", time: "07:30" }, { id: "late", title: "Late", freq: "weekly" }]);
    expect(reminderTask(m, m.reminders[0], "2026-11-27")).toEqual({
      title: "Weigh in", dueDate: "2026-11-27", dueTime: "07:30", priority: "low", tags: ["recur:weekly", reminderTaskTag("coach", "weigh-in")],
    });
  });

  it("a check-in must name an Analysis tab of the mode; at most two", () => {
    const m = sanitizeAiMode(base({
      tabs: [{ title: "Patterns", kind: "insights", focus: "x" }, { title: "Growth", kind: "insights", focus: "y" }, { title: "Week", kind: "insights", focus: "z" }, { title: "Chat", kind: "chat" }],
      checkins: [{ tabId: "patterns", freq: "daily" }, { tabId: "chat", freq: "daily" }, { tabId: "nope" }, { tabId: "growth" }, { tabId: "week" }],
    }), { now: NOW })!;
    expect(m.checkins).toEqual([
      { id: "checkin-patterns", tabId: "patterns", freq: "daily", enabled: true },
      { id: "checkin-growth", tabId: "growth", freq: "weekly", enabled: true },
    ]);
  });

  it("due: never run, or 20 hours (daily) / six and a half days (weekly) since the last run", () => {
    const now = new Date("2026-11-27T13:00:00Z");
    const daily = { id: "c", tabId: "t", freq: "daily" as const, enabled: true };
    const weekly = { ...daily, freq: "weekly" as const };
    expect(checkinDue(daily, null, now)).toBe(true);
    expect(checkinDue(daily, "2026-11-26T13:30:00Z", now)).toBe(true);
    expect(checkinDue(daily, "2026-11-27T01:00:00Z", now)).toBe(false);
    expect(checkinDue(weekly, "2026-11-22T13:00:00Z", now)).toBe(false);
    expect(checkinDue(weekly, "2026-11-20T13:00:00Z", now)).toBe(true);
    expect(checkinDue({ ...daily, enabled: false }, null, now)).toBe(false);
  });

  it("the digest row is read defensively, and keeps only grounded items", () => {
    const d = parseModeDigest(JSON.stringify({ runs: {
      patterns: { at: "2026-11-27T13:00:00Z", read: ["tasks"], items: [{ title: "A", detail: "B", sources: ["tasks"] }, { title: "C", detail: "D", sources: ["journal"] }] },
      broken: { at: "not a date", items: [] },
    } }));
    expect(Object.keys(d.runs)).toEqual(["patterns"]);
    expect(d.runs.patterns.items.map((i) => i.title)).toEqual(["A"]);
    expect(parseModeDigest("{bad")).toEqual({ runs: {} });
  });

  it("a check-in's notification opens its mode", () => {
    expect(notificationRoute({ entityType: "ai_mode", entityId: "fitness-coach" })).toBe("/workspace/mode/fitness-coach");
    expect(notificationRoute({ entityType: "ai_mode", entityId: "../x" })).not.toContain("..");
  });
});
