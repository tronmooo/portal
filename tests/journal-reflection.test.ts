// AI Reflection on a journal entry (owner request 2026-11-30): "an optional
// button called AI Reflection inside each journal entry … Do not automatically
// generate or display reflections … Save the generated reflection alongside
// the journal entry so users can revisit it later."
//
// What is pinned (shared/journal-reflection.ts, server/journal-reflection.ts):
//  - The answer is GROUNDED: a pattern must cite days of the writer's OTHER
//    entries that were sent; a quote must be the writer's own words.
//  - The voice: a diagnosis the writer never used and stock motivational
//    lines are dropped; a reflection without its reading or "What You Might
//    Need to Hear" is unusable and asked for once more, never padded.
//  - It reads only what it may: the entry, plus the writer's own other entries
//    when "past entries" is on — never another person's journal (WA5).
//  - It never changes the entry: the one write is its own row, scoped to the
//    account. Asking again replaces it; delete removes it.
//  - A missing table is "not available yet" BEFORE the model runs (Rule 7).
//  - Words about self-harm put a fixed crisis line at the top, whatever the
//    model said.
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  REFLECTION_SAFETY, entryFingerprint, isUnsupportedLine, parseJournalReflection, readStoredReflection, reflectionAsText,
} from "../shared/journal-reflection";
import { WORKSPACE_AI_ACCESS_PREF, DEFAULT_WORKSPACE_AI_ACCESS, serializeWorkspaceAiAccess, withAccess } from "../shared/workspace-access";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

type Row = Record<string, any>;
const SELF = { id: "p-self", name: "Tron Moore", type: "self", fields: {} };
const BOB = { id: "p-bob", name: "Bob Robertson", type: "person", fields: {} };
const E1 = "11111111-1111-4111-8111-111111111111";
const E2 = "22222222-2222-4222-8222-222222222222";
const E3 = "33333333-3333-4333-8333-333333333333";
const EBOB = "44444444-4444-4444-8444-444444444444";
const ENTRY_TEXT = "Work was a lot again today. My manager moved the deadline up and I said yes even though I'm already stretched. I came home and snapped at Sam over nothing and now I feel awful about it.";

const db: { profiles: Row[]; journal: Row[]; prefs: Record<string, string>; writes: string[] } = { profiles: [], journal: [], prefs: {}, writes: [] };
vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => db.profiles,
    getJournalEntries: async () => db.journal,
    getPreference: async (key: string) => db.prefs[key] ?? null,
  };
  // Any other storage method is recorded by name: a write to the entry would show.
  return { storage: new Proxy(impl, { get: (t, p: string) => (p in t ? t[p] : async () => { db.writes.push(p); return []; }) }) };
});

let modelQueue: Array<string | Error> = [];
let modelCalls: Row[] = [];
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async (req: Row) => {
      modelCalls.push(req);
      const reply = modelQueue.shift() ?? "";
      if (reply instanceof Error) throw reply;
      return { content: [{ type: "text", text: reply }], stop_reason: "end_turn" };
    } };
  },
}));

// ── A stand-in for the service-role client: just what the module uses ───────
let table: Row[] = [];
let missingTable = false;
function fakeClient() {
  const from = (_t: string) => {
    let op: "select" | "upsert" | "delete" = "select";
    let payload: Row | null = null;
    const filters: Array<(r: Row) => boolean> = [];
    let single = false;
    const run = () => {
      if (missingTable) return { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.journal_reflections' in the schema cache" } };
      if (op === "upsert") {
        const at = table.findIndex((r) => r.user_id === payload!.user_id && r.entry_id === payload!.entry_id);
        const row = { id: at >= 0 ? table[at].id : `row-${table.length + 1}`, created_at: at >= 0 ? table[at].created_at : payload!.updated_at, ...payload };
        if (at >= 0) table[at] = row; else table.push(row);
        return { data: row, error: null };
      }
      const hit = table.filter((r) => filters.every((f) => f(r)));
      if (op === "delete") { table = table.filter((r) => !hit.includes(r)); return { data: hit.map((r) => ({ id: r.id })), error: null }; }
      return { data: single ? hit[0] ?? null : hit, error: null };
    };
    const b: any = {
      select: () => b,
      upsert: (p: Row) => { op = "upsert"; payload = p; return b; },
      delete: () => { op = "delete"; return b; },
      eq: (k: string, v: any) => { filters.push((r) => r[k] === v); return b; },
      maybeSingle: () => { single = true; return b; },
      single: () => { single = true; return b; },
      then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
    };
    return b;
  };
  return { from };
}

const good = (over: Row = {}) => JSON.stringify({
  reading: "You took on more than you had room for, and the cost landed on Sam tonight.",
  emotions: [{ name: "Guilt", note: "You keep coming back to how you spoke to Sam.", quote: "snapped at Sam over nothing" }],
  perspectives: ["Saying yes to the deadline and snapping later may be the same thing: no room left."],
  patterns: [{ text: "Late deadlines and short evenings show up together.", days: ["2026-11-20"] }],
  suggestions: ["Tell Sam what the day was like, not just that you're sorry."],
  needToHear: "Snapping at someone you love doesn't cancel out that you love them.\n\nIt might be telling you the yes at work cost more than it looked.",
  ...over,
});

async function mod() {
  const m = await import("../server/journal-reflection");
  m.setReflectionClientForTests(fakeClient());
  return m;
}

beforeEach(() => {
  db.profiles = [SELF, BOB];
  db.journal = [
    { id: E1, date: "2026-11-30", mood: "bad", title: "Deadline", content: ENTRY_TEXT, tags: ["stress:4", "emotion:guilty"], energy: 2, linkedProfiles: [], createdAt: "2026-11-30T20:00:00Z" },
    { id: E2, date: "2026-11-20", mood: "okay", title: "", content: "Another late night finishing the report. Barely talked to anyone at dinner.", tags: [], linkedProfiles: [], createdAt: "2026-11-20T20:00:00Z" },
    { id: E3, date: "2026-11-12", mood: "good", title: "", content: "Walked after work and felt lighter.", tags: [], linkedProfiles: ["p-self"], createdAt: "2026-11-12T20:00:00Z" },
    { id: EBOB, date: "2026-11-18", mood: "awful", title: "", content: "BOB-PRIVATE: Bob's own words about his week.", tags: [], linkedProfiles: ["p-bob"], createdAt: "2026-11-18T20:00:00Z" },
  ];
  db.prefs = {};
  db.writes = [];
  table = [];
  missingTable = false;
  modelQueue = [];
  modelCalls = [];
});

describe("the reflection is grounded and keeps an honest voice", () => {
  it("keeps a pattern only on days of other entries that were sent, and a quote only when it is theirs", () => {
    const r = parseJournalReflection(good({
      patterns: [{ text: "Real one.", days: ["2026-11-20", "2031-01-01"] }, { text: "Invented.", days: ["2025-01-01"] }],
      emotions: [{ name: "Guilt", note: "About Sam.", quote: "snapped at Sam over nothing" }, { name: "Tired", note: "Stretched thin.", quote: "I hate my job" }],
    }), ENTRY_TEXT, ["2026-11-20", "2026-11-12"])!;
    expect(r.patterns).toEqual([{ text: "Real one.", days: ["2026-11-20"] }]);
    expect(r.emotions.map((e) => [e.name, e.quote])).toEqual([["Guilt", "snapped at Sam over nothing"], ["Tired", ""]]);
  });

  it("drops diagnoses and stock motivational lines, sentence by sentence", () => {
    const r = parseJournalReflection(good({
      reading: "You took on more than you had room for. This looks like an anxiety disorder.",
      needToHear: "You've got this! Snapping at Sam doesn't make you a bad partner. Everything happens for a reason.",
      perspectives: ["Stay positive.", "The yes at work and the snap at home may be one story."],
    }), ENTRY_TEXT, [])!;
    expect(r.reading).toBe("You took on more than you had room for.");
    expect(r.needToHear).toBe("Snapping at Sam doesn't make you a bad partner.");
    expect(r.perspectives).toEqual(["The yes at work and the snap at home may be one story."]);
    expect(isUnsupportedLine("You might be depressed.", "")).toBe(false); // a feeling word, not a label
    expect(isUnsupportedLine("This sounds like depression.", ENTRY_TEXT)).toBe(true);
    expect(isUnsupportedLine("You wrote that your ADHD diagnosis makes mornings hard.", "my ADHD diagnosis makes mornings hard")).toBe(false);
  });

  it("is unusable without its reading or What You Might Need to Hear", () => {
    expect(parseJournalReflection(good({ needToHear: "" }), ENTRY_TEXT, [])).toBeNull();
    expect(parseJournalReflection(good({ reading: "You've got this!" }), ENTRY_TEXT, [])).toBeNull();
    expect(parseJournalReflection("I'm sorry you're going through this.", ENTRY_TEXT, [])).toBeNull();
  });

  it("fingerprints the text as reflected on, ignoring the ends", () => {
    expect(entryFingerprint(`  ${ENTRY_TEXT}\n`)).toBe(entryFingerprint(ENTRY_TEXT));
    expect(entryFingerprint(`${ENTRY_TEXT} And then I slept.`)).not.toBe(entryFingerprint(ENTRY_TEXT));
    const stored = readStoredReflection(JSON.parse(good()))!;
    expect(reflectionAsText(stored)).toContain("What You Might Need to Hear");
  });
});

describe("POST/GET/DELETE a reflection (server/journal-reflection.ts)", () => {
  it("reflects on the saved entry with the writer's own other entries, keeps it, and never touches the entry", async () => {
    const m = await mod();
    modelQueue = [good()];
    const out = await m.createReflection("user-1", E1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.reflection.reflection.patterns[0].days).toEqual(["2026-11-20"]);
    expect(out.reflection.fingerprint).toBe(entryFingerprint(ENTRY_TEXT));
    expect(out.reflection.entriesRead).toBe(2);
    expect(out.reflection.boundary).toMatch(/not a therapist/);
    expect(out.reflection.safety).toBeNull();
    const prompt = String(modelCalls[0].messages[0].content);
    expect(prompt).toContain(ENTRY_TEXT);
    expect(prompt).toContain("Another late night");
    expect(prompt).not.toContain("BOB-PRIVATE"); // never another person's journal
    expect(String(modelCalls[0].system)).toMatch(/not a therapist/);
    expect(db.writes).toEqual([]); // the entry is not changed
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ user_id: "user-1", entry_id: E1 });

    // Revisited later: read back without asking the model.
    const read = await m.readReflection("user-1", E1);
    expect(read.ok && read.reflection?.reflection.reading).toMatch(/Sam tonight/);
    expect(modelCalls).toHaveLength(1);
    // Another account sees nothing of it.
    const other = await m.readReflection("user-2", E1);
    expect(other.ok && other.reflection).toBeNull();

    // Asking again replaces the one row.
    modelQueue = [good({ reading: "A second, different reading of the same evening with Sam." })];
    await m.createReflection("user-1", E1);
    expect(table).toHaveLength(1);
    expect(table[0].reflection.reading).toMatch(/second/);

    const del = await m.deleteReflection("user-1", E1);
    expect(del).toEqual({ ok: true, deleted: true });
    const gone = await m.readReflection("user-1", E1);
    expect(gone.ok && gone.reflection).toBeNull();
  });

  it("with past entries switched off reads only the entry, and a pattern has nothing to stand on", async () => {
    db.prefs[WORKSPACE_AI_ACCESS_PREF] = serializeWorkspaceAiAccess(withAccess(DEFAULT_WORKSPACE_AI_ACCESS, "journal", "pastEntries", false));
    const m = await mod();
    modelQueue = [good()];
    const out = await m.createReflection("user-1", E1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(String(modelCalls[0].messages[0].content)).not.toContain("Another late night");
    expect(out.reflection.reflection.patterns).toEqual([]);
    expect(out.reflection.entriesRead).toBe(0);
  });

  it("asks once more after an unusable answer, then fails without inventing one", async () => {
    const m = await mod();
    modelQueue = ["not json", good()];
    expect((await m.createReflection("user-1", E1)).ok).toBe(true);
    modelQueue = ["not json", "still not json"];
    table = [];
    const out = await m.createReflection("user-1", E1);
    expect(out).toMatchObject({ ok: false, status: 502 });
    expect(table).toEqual([]);
  });

  it("refuses what it cannot reflect on, and a missing table before the model runs", async () => {
    const m = await mod();
    expect(await m.createReflection("user-1", "55555555-5555-4555-8555-555555555555")).toMatchObject({ ok: false, status: 404 });
    db.journal[0].content = "Fine day.";
    expect(await m.createReflection("user-1", E1)).toMatchObject({ ok: false, status: 400 });
    db.journal[0].content = ENTRY_TEXT;
    missingTable = true;
    expect(await m.createReflection("user-1", E1)).toMatchObject({ ok: false, status: 503 });
    expect(await m.readReflection("user-1", E1)).toMatchObject({ ok: false, status: 503 });
    expect(modelCalls).toHaveLength(0);
  });

  it("leads with a fixed crisis line when the entry speaks of self-harm", async () => {
    db.journal[0].content = `${ENTRY_TEXT} Some nights I think everyone would be better off without me.`;
    const m = await mod();
    modelQueue = [good()];
    const out = await m.createReflection("user-1", E1);
    expect(out.ok && out.reflection.safety).toBe(REFLECTION_SAFETY);
  });

  it("reads Bob's journal, not the writer's, for an entry written for Bob", async () => {
    db.journal[3].content = "BOB-PRIVATE: Bob had a hard week at school and did not want to talk about it at dinner tonight at all.";
    const m = await mod();
    modelQueue = [good({ patterns: [] })];
    const out = await m.createReflection("user-1", EBOB);
    expect(out.ok).toBe(true);
    const prompt = String(modelCalls[0].messages[0].content);
    expect(prompt).not.toContain("Another late night");
    expect(prompt).not.toContain("Tron");
  });
});
