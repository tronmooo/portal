// AI Reflection on a journal entry (owner requests 2026-11-30): OPTIONAL — "A
// journal entry should remain a personal entry unless the user chooses to
// attach an AI reflection" — and SHORT: one summary paragraph of about 40–70
// words, from a fast model with little context, saved beside the entry.
//
// What is pinned (shared/journal-reflection.ts, server/journal-reflection.ts):
//  - One paragraph: the first, cut back at a sentence past the word limit;
//    an answer too thin to mean anything is asked for once more, never padded.
//  - The voice: a diagnosis the writer never used and stock motivational
//    lines are dropped, sentence by sentence.
//  - It reads only what it may: the entry, plus a few of the writer's own
//    recent entries cut short when "past entries" is on — never another
//    person's journal (WA5). The fast model.
//  - It never changes the entry: the one write is its own row, scoped to the
//    account. Asking again replaces it; delete removes it. A reflection saved
//    in the older, sectioned form reads back as its summary.
//  - A missing table is "not available yet" BEFORE the model runs (Rule 7).
//  - Words about self-harm put a fixed crisis line at the top, whatever the
//    model said.
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  REFLECTION_SAFETY, REFLECTION_WORDS, entryFingerprint, isUnsupportedLine, parseJournalReflection, readStoredReflection, wordCount,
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

const SUMMARY = "Saying yes to the deadline and snapping at Sam tonight may be the same thing: no room left. Snapping at someone you love doesn't cancel out that you love them, and telling Sam what the day held might matter more than the apology. The yes at work cost more than it looked.";
const good = (summary = SUMMARY) => JSON.stringify({ summary });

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

describe("the reflection is one short paragraph in an honest voice", () => {
  it("keeps the first paragraph only, cut back at a sentence when it runs long", () => {
    expect(parseJournalReflection(good(`${SUMMARY}\n\nA second paragraph that is not attached.`), ENTRY_TEXT)!.summary).toBe(SUMMARY);
    const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} says one more specific thing about Sam and the deadline.`).join(" ");
    const cut = parseJournalReflection(good(long), ENTRY_TEXT)!.summary;
    expect(wordCount(cut)).toBeLessThanOrEqual(REFLECTION_WORDS.max);
    expect(cut).toMatch(/\.$/); // ends on a whole sentence
    // Plain text works too; the older JSON keys are read.
    expect(parseJournalReflection(SUMMARY, ENTRY_TEXT)!.summary).toBe(SUMMARY);
    expect(parseJournalReflection(JSON.stringify({ reading: SUMMARY }), ENTRY_TEXT)!.summary).toBe(SUMMARY);
  });

  it("drops diagnoses and stock motivational lines, sentence by sentence", () => {
    const r = parseJournalReflection(good(`You've got this! ${SUMMARY} This looks like an anxiety disorder. Everything happens for a reason.`), ENTRY_TEXT)!;
    expect(r.summary).toBe(SUMMARY);
    expect(isUnsupportedLine("You might be depressed.", "")).toBe(false); // a feeling word, not a label
    expect(isUnsupportedLine("This sounds like depression.", ENTRY_TEXT)).toBe(true);
    expect(isUnsupportedLine("You wrote that your ADHD diagnosis makes mornings hard.", "my ADHD diagnosis makes mornings hard")).toBe(false);
  });

  it("is unusable when too little is left to mean anything", () => {
    expect(parseJournalReflection(good("You've got this!"), ENTRY_TEXT)).toBeNull();
    expect(parseJournalReflection("I'm sorry you're going through this.", ENTRY_TEXT)).toBeNull();
    expect(parseJournalReflection('{"summary": ""}', ENTRY_TEXT)).toBeNull();
  });

  it("fingerprints the text as reflected on, and reads an older sectioned reflection as its summary", () => {
    expect(entryFingerprint(`  ${ENTRY_TEXT}\n`)).toBe(entryFingerprint(ENTRY_TEXT));
    expect(entryFingerprint(`${ENTRY_TEXT} And then I slept.`)).not.toBe(entryFingerprint(ENTRY_TEXT));
    expect(readStoredReflection({ reading: "What I heard.", needToHear: "Old section.", emotions: [] })).toEqual({ summary: "What I heard." });
    expect(readStoredReflection({ summary: SUMMARY })).toEqual({ summary: SUMMARY });
    expect(readStoredReflection({})).toBeNull();
  });
});

describe("POST/GET/DELETE a reflection (server/journal-reflection.ts)", () => {
  it("reflects on the saved entry with the writer's own other entries, keeps it, and never touches the entry", async () => {
    const m = await mod();
    modelQueue = [good()];
    const out = await m.createReflection("user-1", E1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.reflection.reflection.summary).toBe(SUMMARY);
    expect(modelCalls[0].model).toMatch(/haiku/); // the fast model
    expect(modelCalls[0].max_tokens).toBeLessThanOrEqual(400);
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
    expect(read.ok && read.reflection?.reflection.summary).toMatch(/Sam tonight/);
    expect(modelCalls).toHaveLength(1);
    // Another account sees nothing of it.
    const other = await m.readReflection("user-2", E1);
    expect(other.ok && other.reflection).toBeNull();

    // Asking again replaces the one row.
    modelQueue = [good(`A second look. ${SUMMARY}`)];
    await m.createReflection("user-1", E1);
    expect(table).toHaveLength(1);
    expect(table[0].reflection.summary).toMatch(/^A second look/);

    const del = await m.deleteReflection("user-1", E1);
    expect(del).toEqual({ ok: true, deleted: true });
    const gone = await m.readReflection("user-1", E1);
    expect(gone.ok && gone.reflection).toBeNull();
  });

  it("with past entries switched off reads only the entry", async () => {
    db.prefs[WORKSPACE_AI_ACCESS_PREF] = serializeWorkspaceAiAccess(withAccess(DEFAULT_WORKSPACE_AI_ACCESS, "journal", "pastEntries", false));
    const m = await mod();
    modelQueue = [good()];
    const out = await m.createReflection("user-1", E1);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(String(modelCalls[0].messages[0].content)).not.toContain("Another late night");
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
    modelQueue = [good()];
    const out = await m.createReflection("user-1", EBOB);
    expect(out.ok).toBe(true);
    const prompt = String(modelCalls[0].messages[0].content);
    expect(prompt).not.toContain("Another late night");
    expect(prompt).not.toContain("Tron");
  });
});
