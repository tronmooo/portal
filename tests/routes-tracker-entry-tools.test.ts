// Tracker-entry routes that no test drove (docs/WORKFLOW_MATRIX.md):
//
//   POST /api/tracker-entries/:entryId/rescale
//   POST /api/tracker-entries/:entryId/enrich
//   POST /api/enrich/:target/:id
//   POST /api/trackers/smart-entry
//
// The real routes over the real in-memory storage; every assertion reads the
// entry or the profile back from it. Two boundaries are stood in: the model's
// routing decision (`aiDecide`, which runs its own fallback when there is no
// model) and the network (any request that is not to this test's own server
// is refused and counted, so a lookup can never reach a real service).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { NUTRITION_ENRICHMENT_PREF_KEY } from "../shared/nutrition-enrichment";
import { ITEM_ENRICHMENT_FIELD_KEY, ITEM_ENRICHMENT_PREF_KEY } from "../shared/item-identity";

const decide = vi.hoisted(() => ({ answer: null as any, calls: [] as any[] }));
vi.mock("../server/ai-decide", async (original) => {
  const real = await original<typeof import("../server/ai-decide")>();
  return {
    ...real,
    aiDecide: async (opts: any) => {
      decide.calls.push(opts);
      // No model: the caller's own fallback answers, as in production.
      if (decide.answer === null) return { value: await opts.fallback(), source: "ai-error-fallback", durationMs: 0, reason: "no provider available" };
      if (opts.validate && !opts.validate(decide.answer)) return { value: await opts.fallback(), source: "fallback", durationMs: 0, reason: "invalid answer" };
      return { value: decide.answer, source: "ai", durationMs: 0, reason: "ok" };
    },
  };
});

const NUTRITION_FIELDS = [
  { name: "calories", type: "number" as const, unit: "kcal", isPrimary: true },
  { name: "protein", type: "number" as const, unit: "g" },
  { name: "carbs", type: "number" as const, unit: "g" },
  { name: "fat", type: "number" as const, unit: "g" },
  { name: "item", type: "text" as const },
];
const MED_FIELDS = [
  { name: "drug", type: "text" as const, isPrimary: true }, { name: "dosage", type: "number" as const, unit: "mg" }, { name: "unit", type: "text" as const },
];

let h: MemHarness;
let outbound: string[];
const realFetch = globalThis.fetch;
const savedKey = process.env.ANTHROPIC_API_KEY;
let quiet: Array<ReturnType<typeof vi.spyOn>>;

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY;
  decide.answer = null; decide.calls.length = 0;
  outbound = [];
  globalThis.fetch = ((input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    outbound.push(url);
    return Promise.reject(new Error("no network in tests"));
  }) as typeof fetch;
  quiet = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
  h = await startMemHarness();
});
afterEach(async () => {
  await h.close();
  globalThis.fetch = realFetch;
  for (const s of quiet) s.mockRestore();
  if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
});

const nutrition = () => h.mem.createTracker({ name: "Nutrition", category: "nutrition", fields: NUTRITION_FIELDS });
const entryOf = async (id: string) => structuredClone(await h.mem.getTrackerEntry(id));

describe("POST /api/tracker-entries/:entryId/rescale", () => {
  it("scales the entry's nutrients in place: half a portion is half of every figure, in one entry", async () => {
    const t = await nutrition();
    const e = await h.mem.logEntry({ trackerId: t.id, values: { item: "Chicken bowl", calories: 600, protein: 40, carbs: 50, fat: 20 } });
    const r = await h.api("POST", `/api/tracker-entries/${e.id}/rescale`, { factor: 0.5 });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ ok: true, factor: 0.5 });
    const after = await entryOf(e.id);
    expect(after.values).toMatchObject({ item: "Chicken bowl", calories: 300, protein: 20, carbs: 25, fat: 10 });
    expect(after.computed.servingFactor).toBe(0.5);
    expect((await h.mem.getTracker(t.id)).entries).toHaveLength(1);
    // A second edit compounds on what is stored, not on the original.
    await h.api("POST", `/api/tracker-entries/${e.id}/rescale`, { factor: 2, trackerId: t.id });
    expect((await entryOf(e.id)).values.calories).toBe(600);
    expect((await entryOf(e.id)).computed.servingFactor).toBe(1);
  });

  it("refuses a factor that is not a positive number up to 100, and changes nothing", async () => {
    const t = await nutrition();
    const e = await h.mem.logEntry({ trackerId: t.id, values: { item: "Toast", calories: 120 } });
    const before = JSON.stringify(await entryOf(e.id));
    for (const factor of [0, -1, 101, "abc", null, undefined, Infinity]) {
      const r = await h.api("POST", `/api/tracker-entries/${e.id}/rescale`, { factor });
      expect(r.status, `factor ${String(factor)}`).toBe(400);
    }
    expect(JSON.stringify(await entryOf(e.id))).toBe(before);
  });

  it("an entry that does not exist is 404; an entry with nothing to scale is 400 and untouched", async () => {
    const missing = await h.api("POST", "/api/tracker-entries/not-an-entry/rescale", { factor: 0.5 });
    expect(missing.status).toBe(404);
    const notes = await h.mem.createTracker({ name: "Mood notes", category: "custom", fields: [{ name: "note", type: "text", isPrimary: true }] });
    const e = await h.mem.logEntry({ trackerId: notes.id, values: { note: "fine" } });
    const r = await h.api("POST", `/api/tracker-entries/${e.id}/rescale`, { factor: 0.5 });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/no nutrient values/);
    expect((await entryOf(e.id)).values).toEqual({ note: "fine" });
  });
});

describe("POST /api/tracker-entries/:entryId/enrich", () => {
  it("an entry that does not exist is 404", async () => {
    const r = await h.api("POST", "/api/tracker-entries/not-an-entry/enrich", { intent: "auto" });
    expect(r.status).toBe(404);
  });

  it("with Enhanced Nutrition Lookup off it is a no-op: skipped, nothing looked up, the entry as saved", async () => {
    const t = await nutrition();
    const e = await h.mem.logEntry({ trackerId: t.id, values: { item: "Coca-Cola (12 oz)", calories: 150 } });
    await h.mem.setPreference(NUTRITION_ENRICHMENT_PREF_KEY, "off");
    const before = JSON.stringify(await entryOf(e.id));
    const r = await h.api("POST", `/api/tracker-entries/${e.id}/enrich`, { message: "I drank a 12 oz Coke" });
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("skipped");
    expect(r.data.reason).toMatch(/off/i);
    expect(JSON.stringify(await entryOf(e.id))).toBe(before);
    expect(outbound).toEqual([]);
  });

  it("an entry of a tracker that is not Nutrition is skipped and untouched", async () => {
    const run = await h.mem.createTracker({ name: "Running", category: "fitness", fields: [{ name: "distance", type: "number", unit: "mi", isPrimary: true }] });
    const e = await h.mem.logEntry({ trackerId: run.id, values: { distance: 3 } });
    const before = JSON.stringify(await entryOf(e.id));
    const r = await h.api("POST", `/api/tracker-entries/${e.id}/enrich`, {});
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ status: "skipped", reason: "not a nutrition tracker" });
    expect(JSON.stringify(await entryOf(e.id))).toBe(before);
  });

  it("a preview stores a proposal beside the saved numbers; 'reject' keeps the estimate, 'force' writes the product's figures", async () => {
    const t = await nutrition();
    const log = () => h.mem.logEntry({ trackerId: t.id, values: { item: "Coca-Cola (12 oz)", calories: 999 } });
    const kept = await log();
    const proposed = await h.api("POST", `/api/tracker-entries/${kept.id}/enrich`, { message: "I drank a 12 oz Coke", intent: "preview" });
    expect(proposed.status, JSON.stringify(proposed.data)).toBe(200);
    expect(proposed.data.status).toBe("proposed");
    // A proposal changes no value the person sees.
    expect((await entryOf(kept.id)).values.calories).toBe(999);
    expect((await entryOf(kept.id)).computed.nutrition.status).toBe("proposed");

    const rejected = await h.api("POST", `/api/tracker-entries/${kept.id}/enrich`, { intent: "reject" });
    expect(rejected.data.status).toBe("skipped");
    expect((await entryOf(kept.id)).values.calories).toBe(999);
    expect((await entryOf(kept.id)).computed.nutrition.status).toBe("skipped");

    const used = await log();
    await h.api("POST", `/api/tracker-entries/${used.id}/enrich`, { message: "I drank a 12 oz Coke", intent: "preview" });
    expect((await entryOf(used.id)).values.calories).toBe(999);
    const forced = await h.api("POST", `/api/tracker-entries/${used.id}/enrich`, { intent: "force" });
    expect(forced.data.status, JSON.stringify(forced.data)).toBe("applied");
    const after = await entryOf(used.id);
    expect(after.computed.nutrition.status).toBe("applied");
    expect(after.values.calories).not.toBe(999);
    expect(after.values.calories).toBe(after.computed.nutrition.totals.calories.value);
    // The built-in table answered: nothing left this machine.
    expect(outbound).toEqual([]);
  });

  it("an intent the route does not know is treated as 'auto', never as a forced write", async () => {
    const t = await nutrition();
    await h.mem.setPreference(NUTRITION_ENRICHMENT_PREF_KEY, "off");
    const e = await h.mem.logEntry({ trackerId: t.id, values: { item: "Coca-Cola (12 oz)", calories: 999 } });
    const r = await h.api("POST", `/api/tracker-entries/${e.id}/enrich`, { intent: "FORCE-IT" });
    expect(r.data.status).toBe("skipped");
    expect((await entryOf(e.id)).values.calories).toBe(999);
  });
});

describe("POST /api/enrich/:target/:id", () => {
  it("refuses a target it does not know, and answers 404 for a record that does not exist", async () => {
    const bad = await h.api("POST", "/api/enrich/expense/whatever", {});
    expect(bad.status).toBe(400);
    for (const target of ["profile", "tracker-entry", "obligation"]) {
      const r = await h.api("POST", `/api/enrich/${target}/not-a-record`, {});
      expect(r.status, target).toBe(404);
    }
  });

  it("a medication entry is identified from the built-in table: the total dose is computed, the person's own strength stays", async () => {
    const t = await h.mem.createTracker({ name: "Advil", category: "medication", fields: MED_FIELDS });
    const e = await h.mem.logEntry({ trackerId: t.id, values: { drug: "Advil", dosage: 200 } });
    const r = await h.api("POST", `/api/enrich/tracker-entry/${e.id}`, { trackerId: t.id, message: "I took two Advil 200 mg tablets" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ status: "applied", target: "trackerEntry", id: e.id });
    const after = await entryOf(e.id);
    expect(after.values).toMatchObject({ drug: "Advil", dosage: 200, totalDoseMg: 400, activeIngredient: "ibuprofen", unitCount: 2 });
    expect(after.computed.item.attributes.totalDoseMg.calculatedOrDirect).toBe("calculated");
    expect(outbound).toEqual([]);
  });

  it("a Nutrition entry sent here goes to the food lookup, and the answer still names the entry", async () => {
    const t = await nutrition();
    await h.mem.setPreference(NUTRITION_ENRICHMENT_PREF_KEY, "off");
    const e = await h.mem.logEntry({ trackerId: t.id, values: { item: "Coca-Cola (12 oz)", calories: 150 } });
    const r = await h.api("POST", `/api/enrich/tracker-entry/${e.id}`, {});
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ status: "skipped", target: "trackerEntry", id: e.id });
    expect(r.data.reason).toMatch(/Nutrition Lookup is off/);
    expect((await entryOf(e.id)).computed?.item).toBeUndefined();
  });

  it("with Enhanced Item Lookup off, a profile is left exactly as saved", async () => {
    await h.mem.setPreference(ITEM_ENRICHMENT_PREF_KEY, "off");
    const car = await h.mem.createProfile({ type: "vehicle", name: "2021 Honda CR-V EX AWD", fields: { year: 2021, mpgCombined: 31 } });
    const before = JSON.stringify(await h.mem.getProfile(car.id));
    const r = await h.api("POST", `/api/enrich/profile/${car.id}`, { intent: "auto" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ status: "skipped", target: "profile", id: car.id });
    expect(JSON.stringify(await h.mem.getProfile(car.id))).toBe(before);
    expect(outbound).toEqual([]);
  });

  it("with no model to identify an exactly named car, nothing is invented: not applied, and the profile's fields are as saved", async () => {
    const car = await h.mem.createProfile({ type: "vehicle", name: "2021 Honda CR-V EX AWD", fields: { year: 2021, make: "Honda", model: "CR-V", mpgCombined: 31 } });
    const r = await h.api("POST", `/api/enrich/profile/${car.id}`, { message: "add my 2021 Honda CR-V EX AWD" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.status).not.toBe("applied");
    expect(["skipped", "failed"]).toContain(r.data.status);
    const after = await h.mem.getProfile(car.id);
    expect(after.fields).toMatchObject({ year: 2021, make: "Honda", model: "CR-V", mpgCombined: 31 });
    expect(after.fields.mpgCity).toBeUndefined();
    expect(after.fields[ITEM_ENRICHMENT_FIELD_KEY]?.status).not.toBe("applied");
  });
});

describe("POST /api/trackers/smart-entry", () => {
  const seed = async () => {
    const weight = await h.mem.createTracker({ name: "Weight", category: "health", unit: "lbs", fields: [{ name: "weight", type: "number", unit: "lbs", isPrimary: true }] });
    const bp = await h.mem.createTracker({ name: "Blood Pressure", category: "health", fields: [{ name: "systolic", type: "number", unit: "mmHg", isPrimary: true }, { name: "diastolic", type: "number", unit: "mmHg" }] });
    return { weight, bp };
  };
  const entries = async (id: string) => (await h.mem.getTracker(id)).entries;

  it("refuses empty or over-long text before anything is asked", async () => {
    await seed();
    for (const body of [{}, { text: "   " }, { text: 42 }, { text: "x".repeat(501) }]) {
      const r = await h.api("POST", "/api/trackers/smart-entry", body);
      expect(r.status).toBe(400);
    }
    expect(decide.calls).toEqual([]);
  });

  it("with no trackers there is nowhere to log: 404, and nothing is created", async () => {
    const r = await h.api("POST", "/api/trackers/smart-entry", { text: "weighed 178 today" });
    expect(r.status).toBe(404);
    expect(await h.mem.getTrackers()).toEqual([]);
    expect(decide.calls).toEqual([]);
  });

  it("with no model it does not guess: 422, nothing logged", async () => {
    const { weight, bp } = await seed();
    const r = await h.api("POST", "/api/trackers/smart-entry", { text: "weighed 178 today" });
    expect(r.status).toBe(422);
    expect(r.data.entry).toBeUndefined();
    expect(await entries(weight.id)).toEqual([]);
    expect(await entries(bp.id)).toEqual([]);
  });

  it("logs one entry in the tracker the model picked, with the numbers it read", async () => {
    const { weight, bp } = await seed();
    decide.answer = { trackerIndex: 1, values: { systolic: 128, diastolic: 82 }, notes: "after coffee", confidence: 0.9, reason: "blood pressure reading" };
    const r = await h.api("POST", "/api/trackers/smart-entry", { text: "bp 128 over 82 after coffee" });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const stored = await entries(bp.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].values).toMatchObject({ systolic: 128, diastolic: 82 });
    expect(stored[0].notes).toBe("after coffee");
    expect(await entries(weight.id)).toEqual([]);
    // The model was shown the trackers by name and field, and the text.
    expect(decide.calls[0].user).toContain("bp 128 over 82 after coffee");
    expect(decide.calls[0].user).toContain("Blood Pressure");
  });

  it("an unsure answer, a tracker that is not there, or no usable number logs nothing", async () => {
    const { weight, bp } = await seed();
    const answers = [
      { trackerIndex: 0, values: { weight: 178 }, confidence: 0.3, reason: "unsure" },
      { trackerIndex: -1, values: {}, confidence: 0.9, reason: "nothing fits" },
      { trackerIndex: 7, values: { weight: 178 }, confidence: 0.9, reason: "out of range" },
      { trackerIndex: 0, values: { weight: "one seventy eight" }, confidence: 0.9, reason: "no number" },
      { trackerIndex: 0, values: { weight: Number.NaN }, confidence: 0.9, reason: "not finite" },
    ];
    for (const answer of answers) {
      decide.answer = answer;
      const r = await h.api("POST", "/api/trackers/smart-entry", { text: "weighed about one seventy eight" });
      expect(r.status, answer.reason).toBe(422);
    }
    expect(await entries(weight.id)).toEqual([]);
    expect(await entries(bp.id)).toEqual([]);
  });
});
