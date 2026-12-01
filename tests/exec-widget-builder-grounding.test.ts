// The Executive AI Builder, reworked 2026-12-01 (owner: "it's not doing a good
// enough job"). What production answered before the rework, for the smoke
// account: "Calories burned" → the "Smoke Weight" tracker; "show my spending
// and net worth together" → a trackers card; "a large card of my pets" → no
// size. Each case below starts from that kind of model answer.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const create = vi.fn();
vi.mock("../server/anthropic-client", () => ({ getAnthropicClient: () => ({ messages: { create } }) }));

import { buildWidgetsFromPrompt, groundWidget, MAX_BUILD_CARDS } from "../server/exec-widget-builder";
import { parseLayoutCommands } from "../shared/exec-layout-commands";
import { DEFAULT_EXEC_CARD_PREFS } from "../shared/exec-card-prefs";

const ctx = { trackers: [{ name: "Smoke Weight", category: "health" }, { name: "Sleep", category: "health" }, { name: "Walk the Dog", category: "fitness" }] };
const answer = (o: unknown) => create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify(o) }] });

describe("with a model", () => {
  const prev = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test"; create.mockReset(); });
  afterEach(() => { if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev; });

  it("a filter naming something the person never said is dropped", async () => {
    answer({ cards: [{ title: "Weekly Workouts", source: "trackers", match: "Smoke Weight", days: 7, size: "medium" }] });
    const r = await buildWidgetsFromPrompt("my workouts this week", ctx);
    expect(r.cards[0].widget.match).toBeUndefined();
    answer({ cards: [{ title: "Sleep", source: "trackers", match: "Sleep" }] });
    expect((await buildWidgetsFromPrompt("how I sleep", ctx)).cards[0].widget.match).toBe("Sleep");
  });

  it("several cards from one request, each with its size, plus the built-in card", async () => {
    answer({
      cards: [
        { title: "Due This Week", source: "agenda", days: 7, size: "large" },
        { title: "Grocery Spending", source: "expenses", match: "groceries", size: "small" },
        { title: "Calories Burned", source: "trackers", match: "Smoke Weight" },
        { title: "Extra", source: "notes" },
      ],
      builtins: ["money", "nonsense"],
    });
    const r = await buildWidgetsFromPrompt("everything due this week, my grocery spending, calories burned and my net worth", ctx);
    expect(r.cards).toHaveLength(MAX_BUILD_CARDS);
    expect(r.cards.map((c) => [c.widget.source, c.size])).toEqual([["agenda", "large"], ["expenses", "small"], ["trackers", undefined]]);
    expect(r.cards[2].widget.metric).toBe("caloriesBurned");
    expect(r.cards[2].widget.match).toBeUndefined();
    expect(r.builtins).toEqual(["money"]);
    expect(r.by).toBe("ai");
  });

  it("the size the person said wins for a single card", async () => {
    answer({ cards: [{ title: "My Pets", source: "profiles", types: ["pet"], size: "medium" }] });
    const r = await buildWidgetsFromPrompt("make a large card of my pets", ctx);
    expect(r.cards[0].size).toBe("large");
  });

  it("net worth asked of the builder shows the Money card, even when the model forgets", async () => {
    answer({ cards: [{ title: "Spending And Net Worth", source: "trackers" }] });
    const r = await buildWidgetsFromPrompt("show my spending and net worth together", ctx);
    expect(r.builtins).toContain("money");
  });

  it("production, 2026-12-01: 'my car' on a vehicles card is the kind, not a name filter", async () => {
    answer({ cards: [{ title: "Car Value & Service", source: "profiles", types: ["vehicle"], match: "car", size: "large" }] });
    const r = await buildWidgetsFromPrompt("a big card with my car, its value and its next service", ctx);
    expect(r.cards[0].widget.types).toEqual(["vehicle"]);
    expect(r.cards[0].widget.match).toBeUndefined();
  });

  it("production, 2026-12-01: 'everything due this week' gets the agenda card even when the model only names built-ins", async () => {
    answer({ cards: [], builtins: ["schedule", "tasks", "money"] });
    const r = await buildWidgetsFromPrompt("everything due this week", ctx);
    expect(r.cards[0].widget.source).toBe("agenda");
    expect(r.builtins).toEqual([]);
  });

  it("an unusable answer falls back to the rules", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: "sorry" }] });
    const r = await buildWidgetsFromPrompt("everything due this week", ctx);
    expect(r.by).toBe("rules");
    expect(r.cards[0].widget.source).toBe("agenda");
  });
});

describe("without a model (the fixed rules)", () => {
  const prev = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => { delete process.env.ANTHROPIC_API_KEY; });
  afterEach(() => { if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev; });

  it("still answers: agenda, calories burned, size, and net worth alone is the Money card", async () => {
    expect((await buildWidgetsFromPrompt("what's due this week")).cards[0].widget.source).toBe("agenda");
    expect((await buildWidgetsFromPrompt("calories burned")).cards[0].widget.metric).toBe("caloriesBurned");
    expect((await buildWidgetsFromPrompt("a small card of my grocery spending")).cards[0].size).toBe("small");
    const nw = await buildWidgetsFromPrompt("my net worth");
    expect(nw.cards).toEqual([]);
    expect(nw.builtins).toEqual(["money"]);
  });
});

describe("grounding on its own", () => {
  it("keeps a filter the person said, drops one they did not", () => {
    const w = { id: "x", title: "Vet", icon: "paw" as const, source: "tasks" as const, limit: 4 };
    expect(groundWidget({ ...w, match: "vet" }, "my dog's vet visits").match).toBe("vet");
    expect(groundWidget({ ...w, match: "grooming" }, "my dog's vet visits").match).toBeUndefined();
  });
  it("a request with no layout words reaches the builder whole", () => {
    expect(parseLayoutCommands("my sleep and weight", { ...DEFAULT_EXEC_CARD_PREFS, widgets: [] }).rest).toBe("my sleep and weight");
  });
});
