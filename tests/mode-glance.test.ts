// A mode's Overview dashboard (owner, 2026-11-29: "personalized information").
//
// What is pinned: the dashboard owns no figure — it is the chat home's own
// tiles, rows and lines — and shows ONLY what the mode is allowed to read. A
// mode that may not read money shows no money, and a line with nothing behind
// it is not shown.
import { describe, it, expect } from "vitest";
import { modeDashboard, kpiSource } from "../shared/mode-glance";
import type { ChatHome } from "../shared/chat-home";
import { INSIGHT_KINDS, INSIGHT_MAX_AGE_MS, groupInsights, insightStands, parseModeInsights } from "../shared/ai-modes";

const home: ChatHome = {
  lines: [],
  kpis: [
    { key: "sleep", icon: "sleep", label: "Sleep", state: "ready", value: "6.4", unit: "h" },
    { key: "tracker:t1:minutes", icon: "tracker", label: "Meditation", state: "ready", value: "40", unit: "min" },
    { key: "spending", icon: "spending", label: "Spending", state: "ready", value: "$1.2k", note: "this month" },
    { key: "networth", icon: "networth", label: "Net Worth", state: "ready", value: "$84k" },
  ],
  insights: [
    { key: "wellness", icon: "wellness", title: "Wellness", text: "Sleep is up.", state: "ready" },
    { key: "finance", icon: "finance", title: "Finance", text: "Groceries lead.", state: "ready" },
    { key: "mindset", icon: "mindset", title: "Mindset", text: "Nothing written yet.", state: "untracked" },
    { key: "assets", icon: "assets", title: "Assets", text: "Two vehicles.", state: "ready" },
  ],
  glance: [
    { key: "tasks", icon: "tasks", label: "Tasks", detail: "3 due today", state: "ready" },
    { key: "events", icon: "event", label: "Events", detail: "Dentist 3pm", state: "ready" },
    { key: "bills", icon: "bill", label: "Bills", detail: "Phone due Friday", state: "ready" },
    { key: "workout", icon: "workout", label: "Workout", detail: "Ran 2 mi", state: "ready" },
    { key: "hydration", icon: "water", label: "Water", detail: "5 cups", state: "ready", progress: 0.6 },
  ],
};
const keys = (d: ReturnType<typeof modeDashboard>) => ({ kpis: d.kpis.map((k) => k.key), glance: d.glance.map((g) => g.key), lines: d.insights.map((i) => i.key) });

describe("the dashboard shows only what the mode may read", () => {
  it("a fitness mode: health and tasks, no money", () => {
    expect(keys(modeDashboard(["health", "tasks"], home))).toEqual({ kpis: ["sleep", "tracker:t1:minutes"], glance: ["tasks", "workout", "hydration"], lines: ["wellness"] });
  });
  it("a money mode: spending, net worth and bills, no health", () => {
    expect(keys(modeDashboard(["finance"], home))).toEqual({ kpis: ["spending", "networth"], glance: ["bills"], lines: ["finance"] });
  });
  it("a mechanic: what is owned, and the calendar", () => {
    expect(keys(modeDashboard(["assets", "calendar"], home))).toEqual({ kpis: ["networth"], glance: ["events"], lines: ["assets"] });
  });
  it("the journal line shows only for a mode that reads the journal, and never when nothing is behind it", () => {
    expect(modeDashboard(["journal"], home).insights).toEqual([]);
    const written: ChatHome = { ...home, insights: home.insights.map((i) => (i.key === "mindset" ? { ...i, state: "ready", text: "Mostly calm." } : i)) };
    expect(modeDashboard(["journal"], written).insights.map((i) => i.key)).toEqual(["mindset"]);
    expect(modeDashboard(["health"], written).insights.map((i) => i.key)).toEqual(["wellness"]);
  });
  it("a mode that reads none of it has no dashboard — and the figures are the home's own objects, never copies", () => {
    expect(modeDashboard(["profile", "notes", "documents"], home).empty).toBe(true);
    expect(modeDashboard(["health"], home).kpis[0]).toBe(home.kpis[0]);
    expect(kpiSource({ key: "spending" })).toBe("finance");
    expect(kpiSource({ key: "tracker:x:y" })).toBe("health");
  });
});

describe("findings have a kind, and a kept answer has a shelf life", () => {
  it("a kind the model made up is a pattern; findings read patterns → wins → watch → next", () => {
    const items = parseModeInsights(JSON.stringify({ items: [
      { kind: "next", title: "Do it", detail: "A step.", sources: ["tasks"] },
      { kind: "sparkle", title: "Odd", detail: "No such kind.", sources: ["tasks"] },
      { kind: "win", title: "Good", detail: "Going well.", sources: ["tasks"] },
      { kind: "watch", title: "Hmm", detail: "Keep an eye.", sources: ["journal"] },
    ] }), ["tasks"])!;
    expect(items.map((i) => i.kind)).toEqual(["next", "pattern", "win"]);
    expect(groupInsights(items).map((g) => [g.kind, g.label, g.items.length])).toEqual([["pattern", "Patterns", 1], ["win", "Going well", 1], ["next", "Next steps", 1]]);
    expect(INSIGHT_KINDS).toEqual(["pattern", "win", "watch", "next"]);
  });
  it("a kept answer stands for a day, for the same question only", () => {
    const at = "2026-11-29T10:00:00.000Z";
    const run = { at, items: [], read: [], focus: "Q?" } as any;
    expect(insightStands(run, "Q?", new Date("2026-11-29T20:00:00Z"))).toBe(true);
    expect(insightStands(run, "Q?", new Date(Date.parse(at) + INSIGHT_MAX_AGE_MS))).toBe(false);
    expect(insightStands(run, "Another?", new Date("2026-11-29T20:00:00Z"))).toBe(false);
    expect(insightStands(null, "Q?", new Date())).toBe(false);
    // A run dated in the future (a clock that moved) does not stand.
    expect(insightStands(run, "Q?", new Date("2026-11-29T09:00:00Z"))).toBe(false);
  });
});

describe("what a mode reads, as data domains", () => {
  it("every source names its domains; the version map is cut down to them", async () => {
    const { MODE_SOURCES, MODE_SOURCE_DOMAINS, versionsForSources, dataMovedSince } = await import("../shared/ai-modes");
    for (const s of MODE_SOURCES) expect(MODE_SOURCE_DOMAINS[s].length, s).toBeGreaterThan(0);
    const map = { tasks: 5, expenses: 9, trackers: 2, epoch: 100, junk: "x" };
    expect(versionsForSources(["tasks", "health"], map)).toEqual({ tasks: 5, trackers: 2 });
    expect(versionsForSources(["tasks"], [])).toEqual({});
    expect(versionsForSources(["tasks"], null)).toEqual({});
    expect(dataMovedSince({ tasks: 5 }, { tasks: 5 })).toBe(false);
    expect(dataMovedSince({ tasks: 5 }, { tasks: 6 })).toBe(true);
    // A source switched on since: its records are news to the kept answer.
    expect(dataMovedSince({ tasks: 5 }, { tasks: 5, trackers: 2 })).toBe(true);
    expect(dataMovedSince({ tasks: 5 }, { tasks: 5, trackers: 0 })).toBe(false);
    // An answer kept before versions were recorded is judged by its age alone.
    expect(dataMovedSince(undefined, { tasks: 9 })).toBe(false);
  });
});
