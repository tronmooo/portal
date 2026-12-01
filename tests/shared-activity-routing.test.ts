// "Sarah and I played soccer for 30 minutes" is TWO records, not one.
//
// Reported 2026-09-02: that sentence produced a single soccer entry on the
// user's own tracker. Sarah's Soccer tracker — which exists — got nothing, and
// nothing in the reply said so. The owner extractor only ever looked for a
// single owner ("for Robert", "Robert's …"), so a joint subject named nobody
// and the activity quietly defaulted to the user.
//
// Detection is deterministic; the write is the model's, steered by a [ROUTER]
// line. So this pins both halves: the shape is recognised, and the directive
// names every participant and asks for one entry each.
//
// 2026-12-01: the detection is shared/profile-attribution.ts — the one reading
// of who each clause belongs to, used by every AI door — and the directive is
// its [WHO] block. These are the same sentences, held to the same answers.
import { describe, it, expect, vi } from "vitest";
import { planAttribution, attributionDirective } from "@shared/profile-attribution";

vi.mock("../server/storage", () => ({
  storage: new Proxy({ _timezone: "America/Los_Angeles" } as Record<string, any>, {
    get: (t: any, p: string) => (p in t ? t[p] : async () => []),
  }),
}));
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

const PROFILES = [
  { id: "p-self", name: "Poop", type: "self" },
  { id: "p-sarah", name: "Sarah Miller", type: "person" },
  { id: "p-jane", name: "Jane QA", type: "person" },
];

const REPORTED =
  "I ran 2 miles this morning in about 19 minutes and drank 24 oz of water afterward. " +
  "Sarah and I played soccer for 30 minutes this afternoon, pretty high intensity. " +
  "Sarah ate some grilled chicken, rice, and broccoli afterward and drank a bottle of water. " +
  "I also did 25 push-ups when we got home. create a task me to buy more chicken this week.";

const shared = (msg: string) => planAttribution({ message: msg, profiles: PROFILES }).clauses.filter((c) => c.shared);

describe("a joint subject is several participants", () => {
  it("reads a joint subject as several participants", () => {
    const cases: Array<[string, string[]]> = [
      ["Sarah and I played soccer for 30 minutes", ["p-self", "p-sarah"]],
      ["Sarah and I both played soccer", ["p-self", "p-sarah"]],
      ["Me and Sarah went for a run", ["p-self", "p-sarah"]],
      ["Sarah, Jane and I ran 3 miles", ["p-self", "p-sarah", "p-jane"]],
      ["Sarah and Jane played tennis", ["p-sarah", "p-jane"]],
    ];
    for (const [msg, ids] of cases) {
      const [hit] = shared(msg);
      expect(hit, msg).toBeTruthy();
      expect([...hit.ownerIds].sort(), msg).toEqual([...ids].sort());
    }
  });

  it("stays silent on a single subject, a food list, and a possessive", () => {
    for (const msg of [
      "I ran 2 miles this morning",
      "Sarah ate some grilled chicken, rice, and broccoli afterward",
      "log grilled chicken and rice for Sarah",
      "I drank 24 oz of water and did 25 push-ups",
      "Sarah's soccer practice is at 4",
      "Grilled Chicken and Rice go together",
      "Mallory and I played soccer",
    ]) {
      expect(shared(msg), msg).toEqual([]);
    }
  });

  it("reads the full reported message clause by clause", () => {
    const plan = planAttribution({ message: REPORTED, profiles: PROFILES });
    expect(plan.clauses.map((c) => [c.text.slice(0, 24), c.ownerIds])).toEqual([
      ["I ran 2 miles this morni", ["p-self"]],
      ["Sarah and I played socce", ["p-self", "p-sarah"]],
      ["Sarah ate some grilled c", ["p-sarah"]],
      ["I also did 25 push-ups w", ["p-self"]],
      ["create a task me to buy ", ["p-self"]],
    ]);
  });
});

describe("the [WHO] directive tells the model to write one entry per participant", () => {
  it("names both participants for the reported message", () => {
    const directive = attributionDirective(planAttribution({ message: REPORTED, profiles: PROFILES })) || "";
    // The profile's real name, not the nickname the user typed.
    expect(directive).toContain('"Sarah and I played soccer for 30 minutes this afternoon, pretty high intensity" → the user (no forProfile) AND Sarah Miller (forProfile:"Sarah Miller") — a SEPARATE entry for EACH person');
    expect(directive).toContain('"Sarah ate some grilled chicken, rice, and broccoli afterward and drank a bottle of water" → Sarah Miller (forProfile:"Sarah Miller")');
  });

  it("handles a shared activity between two OTHER people, with no user entry", () => {
    const directive = attributionDirective(planAttribution({ message: "Sarah and Jane played tennis for an hour", profiles: PROFILES })) || "";
    expect(directive).toContain('Sarah Miller (forProfile:"Sarah Miller") AND Jane QA (forProfile:"Jane QA") — a SEPARATE entry for EACH person');
    expect(directive).not.toMatch(/→ the user/);
  });
});

// ── One nutrition tracker per profile ───────────────────────────────────────
// "There is no calorie tracker, it should go in nutrition" (2026-09-02).
// log_tracker_entry already resolved the aliases onto the existing Nutrition
// tracker; create_tracker's duplicate check did not, so a create call for
// "Calories" would have stood a second nutrition tracker up beside the real
// one.
describe("nutrition tracker aliases", () => {
  it("treats every usual name for the nutrition tracker as the same tracker", async () => {
    const { isNutritionTrackerName } = await import("@shared/nutrition-shaped");
    for (const n of ["Calories", "calorie counter", "Nutrition", "Food Log", "Macros", "Diet", "Meal Log", "Daily Nutrition"]) {
      expect(isNutritionTrackerName(n), n).toBe(true);
    }
  });

  it("does not swallow a real tracker that merely mentions food", async () => {
    const { isNutritionTrackerName } = await import("@shared/nutrition-shaped");
    for (const n of ["Grilled Chicken", "Soccer", "Running", "Bench Press", "Dog Food Cost", "Blood Pressure"]) {
      expect(isNutritionTrackerName(n), n).toBe(false);
    }
  });
});
