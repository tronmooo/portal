// Owner, 2026-12-01 (screenshot): "Calories burned — this is not working. I
// said create an AI customization, but it didn't work." The AI Builder filed
// "Calories Burned" under the Nutrition tracker and the card read
// "Nutrition 0.3 g". A calories-burned card totals WORKOUT trackers only.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const create = vi.fn();
vi.mock("../server/anthropic-client", () => ({ getAnthropicClient: () => ({ messages: { create } }) }));

import { sanitizeWidget, inferWidgetFromText, buildWidgetView, describeWidget } from "../shared/exec-widgets";
import { buildWidgetFromPrompt } from "../server/exec-widget-builder";

const TODAY = "2026-12-01";
const at = (day: string) => `${day}T17:00:00.000Z`;
const logged = (day: string, cal: number, values: Record<string, unknown> = {}) => ({
  id: `${day}-${cal}`, timestamp: at(day), values,
  computed: { caloriesBurned: cal, caloriesBurnedSource: "logged" },
});
const trackers = [
  { id: "nut", name: "Nutrition", category: "nutrition", fields: [{ name: "fiber", unit: "g" }, { name: "calories", unit: "kcal" }],
    entries: [{ id: "n1", timestamp: at("2026-11-25"), values: { fiber: 0.3, calories: 650 } }] },
  { id: "dog", name: "Walk the Dog", category: "fitness", fields: [{ name: "duration", unit: "min" }],
    entries: [logged("2026-12-01", 43, { duration: 15 }), logged("2026-11-28", 60, { duration: 20 })] },
  { id: "run", name: "Running", category: "fitness", fields: [{ name: "distance", unit: "mi" }],
    entries: [logged("2026-11-29", 300, { distance: 3 }), logged("2026-11-01", 999, { distance: 9 })] },
  { id: "bath", name: "Bathroom Visits", category: "health", fields: [{ name: "count" }],
    entries: [{ id: "b1", timestamp: at("2026-12-01"), values: { count: 1 } }] },
];

describe("a Calories Burned card reads workouts, never food", () => {
  it("the fixed rules read the request as calories burned", () => {
    for (const said of ["Calories burned", "calories I burned this week", "how many calories I burn", "active energy"]) {
      const w = inferWidgetFromText(said, "c");
      expect(w.source, said).toBe("trackers");
      expect(w.metric, said).toBe("caloriesBurned");
      expect(w.match, said).toBeUndefined();
    }
    // Calories EATEN stays a plain tracker card.
    expect(inferWidgetFromText("calories eaten", "c").metric).toBeUndefined();
  });

  it("totals workout trackers: today, and each activity over 7 days", () => {
    const w = inferWidgetFromText("Calories burned", "c");
    const view = buildWidgetView(w, { trackers }, TODAY);
    expect(view.rows.map((r) => [r.title, r.right])).toEqual([["Running", "300 cal"], ["Walk the Dog", "103 cal"]]);
    expect(view.rows.some((r) => /Nutrition|Bathroom/.test(r.title))).toBe(false);
    expect(view.headline).toEqual({ label: "Today", value: "43 cal · 403 in 7 days" });
    expect(describeWidget(w)).toMatch(/Food and nutrition trackers are not counted/);
  });

  it("repairs a card saved before: a tracker card titled Calories Burned matching Nutrition", () => {
    const saved = sanitizeWidget({ id: "cb", title: "Calories Burned", icon: "flame", source: "trackers", match: "Nutrition", limit: 4 })!;
    expect(saved.metric).toBe("caloriesBurned");
    expect(saved.match).toBeUndefined();
    const view = buildWidgetView(saved, { trackers }, TODAY);
    expect(view.rows.map((r) => r.title)).toEqual(["Running", "Walk the Dog"]);
  });

  describe("the AI Builder", () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test"; create.mockReset(); });
    afterEach(() => { if (prev === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev; });

    it("a model that files it under Nutrition is overruled", async () => {
      create.mockResolvedValue({ content: [{ type: "text", text: '{"title":"Calories Burned","source":"trackers","match":"Nutrition","icon":"heart"}' }] });
      const got = await buildWidgetFromPrompt("Calories burned", { trackerNames: ["Nutrition", "Walk the Dog"] }, "w1");
      expect(got.widget.source).toBe("trackers");
      expect(got.widget.metric).toBe("caloriesBurned");
      expect(got.widget.match).toBeUndefined();
    });

    it("a model that files it under expenses is overruled by the rules", async () => {
      create.mockResolvedValue({ content: [{ type: "text", text: '{"title":"Calories Burned","source":"expenses"}' }] });
      const got = await buildWidgetFromPrompt("calories burned", {}, "w2");
      expect(got.by).toBe("rules");
      expect(got.widget.metric).toBe("caloriesBurned");
    });
  });
});
