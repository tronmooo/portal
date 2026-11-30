// Workspace AI routes that no test drove through HTTP (docs/WORKFLOW_MATRIX.md):
//
//   POST /api/workspace/document/assist      POST /api/workspace/document/review
//   POST /api/workspace/journal/coach        POST /api/workspace/journal/insights
//   POST /api/workspace/journal/prompts      POST /api/workspace/notes/categorize
//   GET / DELETE /api/workspace/journal/entries/:id/reflection
//   GET  /api/workspace/modes/:id/digest
//
// tests/workspace-intel.test.ts pins what each AI FUNCTION does; this file
// pins what the ROUTE does with it: with no provider it answers 503
// AI_UNAVAILABLE; with one it answers a proposal and writes none of the
// person's records (W5, WA3). The real routes over the real in-memory
// storage; the model SDK is stood in, as in the function suites.
//
// ORDER MATTERS: the "no AI provider" tests run first, because the server
// keeps the model client it built for as long as the process lives.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";
import { memoryKey } from "../shared/ai-memory";
import { modeDigestKey } from "../shared/ai-modes";

const model = vi.hoisted(() => ({ reply: "" as string | Error, calls: [] as any[] }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async (req: any) => {
      model.calls.push(req);
      if (model.reply instanceof Error) throw model.reply;
      return { content: [{ type: "text", text: model.reply }], stop_reason: "end_turn" };
    } };
  },
}));

const saved = process.env.ANTHROPIC_API_KEY;
let h: MemHarness;
let prefWrites: string[];
let quiet: Array<ReturnType<typeof vi.spyOn>>;
let seeded: { self: string; noteFiled: string; noteA: string; noteB: string; today: string; old: string };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const DOC = "<p>Dear Hiring Manager, I am writting to apply for the nursing position at Mercy Hospital.</p><p>The interview is on Tuesday. Please call me on [Missing: phone number] before Wednesday.</p>";

async function boot() {
  prefWrites = [];
  h = await startMemHarness();
  const mem = h.mem;
  const self = await mem.createProfile({ type: "self", name: "Tron Moore", fields: { email: "tron@example.test", occupation: "Nurse" } });
  // A few milliseconds apart: notes are listed newest first, and three made in
  // the same millisecond could be labelled N1..N3 in any order under load.
  const note = async (title: string, content: string, tags: string[] = []) => {
    await new Promise((r) => setTimeout(r, 5));
    return mem.createArtifact({ type: "note", title, content, tags, items: [], linkedProfiles: [], pinned: false });
  };
  const entry = (date: string, content: string) => mem.createJournalEntry({ date, mood: "okay", content, tags: [], linkedProfiles: [] });
  seeded = {
    self: self.id,
    noteFiled: (await note("Trip plan", "Fly to Lisbon in March.", ["category:Travel"])).id,
    noteA: (await note("Budget", "Trip fund: 1200 saved of 3000.")).id,
    noteB: (await note("Ideas", "Learn Portuguese before Lisbon.")).id,
    today: (await entry(daysAgo(2), "Work was heavy and I snapped at Sam after the night shift.")).id,
    old: (await entry(daysAgo(9), "A calm walk by the river helped me slow down.")).id,
  };
  await entry(daysAgo(30), "Worried about the Lisbon budget again.");
  // Every preference row written from here on — except the device's time
  // zone, which the request middleware keeps from the X-Timezone header.
  const set = mem.setPreference.bind(mem);
  mem.setPreference = async (key: string, value: string) => { if (key !== "timezone") prefWrites.push(key); return set(key, value); };
}
/** Everything the person owns, as stored. */
const records = async () => JSON.stringify({
  profiles: await h.mem.getProfiles(), artifacts: await h.mem.getArtifacts(), journal: await h.mem.getJournalEntries(),
  documents: await h.mem.getDocuments(), tasks: await h.mem.getTasks(), events: await h.mem.getEvents(), trackers: await h.mem.getTrackers(),
});

beforeEach(() => {
  model.reply = "An answer."; model.calls.length = 0;
  quiet = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(async () => {
  await h?.close();
  for (const s of quiet) s.mockRestore();
  if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
});

const AI_POSTS: Array<[string, any]> = [
  ["/api/workspace/document/assist", { instruction: "Write a cover letter for a nursing position" }],
  ["/api/workspace/document/review", { html: DOC, title: "Cover letter" }],
  ["/api/workspace/journal/coach", { messages: [{ role: "user", content: "What patterns do you notice?" }] }],
  ["/api/workspace/journal/insights", { focus: "insights" }],
  ["/api/workspace/journal/prompts", {}],
  ["/api/workspace/notes/categorize", {}],
];

describe("with no AI provider", () => {
  beforeEach(() => { delete process.env.ANTHROPIC_API_KEY; });

  it("every workspace AI route answers 503 AI_UNAVAILABLE, marked, with the sentence the screen shows — and writes nothing", async () => {
    await boot();
    const before = await records();
    for (const [path, body] of AI_POSTS) {
      const r = await h.api("POST", path, body);
      expect(r.status, `${path} ${JSON.stringify(r.data)}`).toBe(503);
      expect(r.data.code, path).toBe("AI_UNAVAILABLE");
      expect(r.headers["x-ai-unavailable"], path).toBe("1");
      expect(r.data.error, path).toMatch(/isn't available right now/);
    }
    expect(await records()).toBe(before);
    expect(prefWrites).toEqual([]);
    expect(model.calls).toEqual([]);
  });

  it("a refusal that is not about the provider keeps its own status, unmarked", async () => {
    await boot();
    const r = await h.api("POST", "/api/workspace/document/review", { html: "<p>Hi</p>" });
    expect(r.status).toBe(400);
    expect(r.data.code).toBeUndefined();
    expect(r.headers["x-ai-unavailable"]).toBeUndefined();
  });
});

describe("with a model: each route answers a proposal and writes none of the person's records", () => {
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test-key-not-used"; });

  it("document/assist returns a sanitized draft with its blanks, and creates no document", async () => {
    await boot();
    const before = await records();
    model.reply = "TITLE: Cover Letter\n<h1>Tron Moore</h1><p>Call me on [Missing: phone number].</p><script>alert(1)</script><p onclick=\"x()\">Sincerely</p>";
    const r = await h.api("POST", "/api/workspace/document/assist", { instruction: "Write a cover letter for a nursing position" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ ok: true, title: "Cover Letter", blanks: ["phone number"], revised: false });
    expect(r.data.html).toContain("<h1>Tron Moore</h1>");
    expect(r.data.html).not.toMatch(/script|onclick|alert/);
    expect(await records()).toBe(before);
    expect(prefWrites).toEqual([]);
  });

  it("document/assist refuses an empty instruction before the model is asked", async () => {
    await boot();
    for (const body of [{}, { instruction: "   " }, { instruction: 42 }]) {
      expect((await h.api("POST", "/api/workspace/document/assist", body)).status).toBe(400);
    }
    expect(model.calls).toEqual([]);
  });

  it("document/review quotes only what is in the document, counts the blanks itself, and changes nothing", async () => {
    await boot();
    const before = await records();
    model.reply = JSON.stringify({ findings: [
      { category: "grammar", quote: "I am writting to apply", issue: "Spelling.", suggestion: "writing" },
      { category: "clarity", quote: "A sentence that is not in the document", issue: "Invented.", suggestion: "x" },
    ] });
    const r = await h.api("POST", "/api/workspace/document/review", { html: DOC, title: "Cover letter" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.findings.map((f: any) => [f.category, f.quote])).toEqual([
      ["missing", "[Missing: phone number]"],
      ["grammar", "I am writting to apply"],
    ]);
    expect(await records()).toBe(before);
    expect(prefWrites).toEqual([]);
  });

  it("document/review: a model that fails is 502 'nothing was changed', asked twice and no more", async () => {
    await boot();
    model.reply = new Error("overloaded");
    const r = await h.api("POST", "/api/workspace/document/review", { html: DOC });
    expect(r.status).toBe(502);
    expect(r.data.findings).toBeUndefined();
    expect(model.calls).toHaveLength(2);
  });

  it("journal/coach answers with its boundary, reads the journal, and saves only its own memory row", async () => {
    await boot();
    const before = await records();
    model.reply = 'That sounds exhausting. What comes before it?\n\nREMEMBER: ["Sam is their partner"]';
    const r = await h.api("POST", "/api/workspace/journal/coach", { messages: [{ role: "user", content: "I keep snapping at Sam after night shifts." }] });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.answer).toBe("That sounds exhausting. What comes before it?");
    expect(r.data.boundary).toMatch(/not a therapist/i);
    expect(r.data.remembered).toEqual(["Sam is their partner"]);
    expect(String(model.calls[0].system)).toContain("I snapped at Sam after the night shift");
    // No entry, note or profile changed; the one row written is the coach's own memory.
    expect(await records()).toBe(before);
    expect(prefWrites.length).toBeGreaterThan(0);
    expect(prefWrites.filter((k) => k !== memoryKey("journal"))).toEqual([]);
  });

  it("journal/coach refuses a conversation that does not end with the person's message", async () => {
    await boot();
    for (const body of [{}, { messages: [] }, { messages: [{ role: "assistant", content: "hi" }] }, { messages: "hello" }]) {
      expect((await h.api("POST", "/api/workspace/journal/coach", body)).status).toBe(400);
    }
    expect(model.calls).toEqual([]);
    expect(prefWrites).toEqual([]);
  });

  it("journal/insights keeps only observations that stand on a day with an entry, and writes nothing", async () => {
    await boot();
    const before = await records();
    model.reply = JSON.stringify({
      patterns: [{ title: "Work spills over", detail: "A hard shift shows up at home.", days: [daysAgo(2), "1999-01-01"] }, { title: "Invented", detail: "No entry behind it.", days: ["1999-01-01"] }],
      concerns: [], changes: [], progress: [],
    });
    const r = await h.api("POST", "/api/workspace/journal/insights", { focus: "insights" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const patterns = r.data.insights.sections.find((s: any) => s.key === "patterns");
    expect(patterns.items.map((i: any) => i.title)).toEqual(["Work spills over"]);
    expect(patterns.items[0].days).toEqual([daysAgo(2)]);
    expect(await records()).toBe(before);
    expect(prefWrites).toEqual([]);
  });

  it("journal/prompts answers prompts from the entries; with no entries it is 400 and the model is not asked", async () => {
    await boot();
    const before = await records();
    model.reply = JSON.stringify({ prompts: ["What would make the next talk with Sam easier?", "What did the river walk give you?"] });
    const r = await h.api("POST", "/api/workspace/journal/prompts", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.prompts).toEqual(["What would make the next talk with Sam easier?", "What did the river walk give you?"]);
    expect(await records()).toBe(before);
    expect(prefWrites).toEqual([]);

    for (const e of await h.mem.getJournalEntries()) await h.mem.deleteJournalEntry(e.id);
    model.calls.length = 0;
    const none = await h.api("POST", "/api/workspace/journal/prompts", {});
    expect(none.status).toBe(400);
    expect(none.data.prompts).toBeUndefined();
    expect(model.calls).toEqual([]);
  });

  it("notes/categorize suggests a category for the unfiled notes only, and files none of them", async () => {
    await boot();
    const before = await records();
    model.reply = JSON.stringify({ suggestions: [{ note: "N1", category: "travel" }, { note: "N2", category: "travel" }, { note: "N3", category: "Languages" }, { note: "N9", category: "Nowhere" }] });
    const r = await h.api("POST", "/api/workspace/notes/categorize", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.uncategorized).toBe(2);
    expect(r.data.suggestions).toHaveLength(2);
    expect(r.data.suggestions.map((s: any) => s.id).sort()).toEqual([seeded.noteA, seeded.noteB].sort());
    // An existing category keeps its own spelling; a note the model made up is dropped.
    expect(r.data.suggestions.map((s: any) => s.id)).not.toContain(seeded.noteFiled);
    expect(r.data.suggestions.map((s: any) => s.category).sort()).toEqual(["Languages", "Travel"]);
    // The stored notes are exactly as they were: no tag was added.
    expect(await records()).toBe(before);
    for (const id of [seeded.noteA, seeded.noteB]) expect((await h.mem.getArtifact(id)).tags).toEqual([]);
    expect(prefWrites).toEqual([]);
  });

  it("the AI routes share one limit: the thirteenth request in a minute is refused before the model is asked", async () => {
    await boot();
    model.reply = JSON.stringify({ prompts: ["One good question about the week?"] });
    for (let i = 0; i < 12; i++) expect((await h.api("POST", "/api/workspace/journal/prompts", {})).status).toBe(200);
    const calls = model.calls.length;
    const r = await h.api("POST", "/api/workspace/notes/categorize", {});
    expect(r.status).toBe(429);
    expect(model.calls).toHaveLength(calls);
  });
});

describe("a journal entry's saved reflection", () => {
  let sb: FakeSupabase;
  const bootReflection = async () => {
    await boot();
    sb = makeFakeSupabase();
    (await import("../server/journal-reflection")).setReflectionClientForTests(sb);
    sb.tables.journal_reflections = [
      { id: "r-1", user_id: h.userId, entry_id: seeded.today, reflection: { summary: "You were tired, and Sam was near.", entriesRead: 2 }, entry_fingerprint: "stale-print", created_at: "2026-11-28T10:00:00Z", updated_at: "2026-11-29T10:00:00Z" },
      { id: "r-other", user_id: "someone-else", entry_id: seeded.old, reflection: { summary: "Not this account's." }, entry_fingerprint: "x", created_at: "2026-11-28T10:00:00Z", updated_at: "2026-11-28T10:00:00Z" },
    ];
  };
  afterEach(async () => { (await import("../server/journal-reflection")).setReflectionClientForTests(null); });

  it("GET reads the saved reflection, and null — not another account's — for an entry with none; it generates nothing", async () => {
    await bootReflection();
    const r = await h.api("GET", `/api/workspace/journal/entries/${seeded.today}/reflection`);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.ok).toBeUndefined();
    expect(r.data.reflection).toMatchObject({ entryId: seeded.today, reflection: { summary: "You were tired, and Sam was near." }, fingerprint: "stale-print", createdAt: "2026-11-29T10:00:00Z", entriesRead: 2 });
    expect(r.data.reflection.boundary).toMatch(/not a therapist/i);
    const none = await h.api("GET", `/api/workspace/journal/entries/${seeded.old}/reflection`);
    expect(none.status).toBe(200);
    expect(none.data).toEqual({ reflection: null });
    expect(model.calls).toEqual([]);
    expect(sb.log.every((q) => q.op === "select")).toBe(true);
  });

  it("GET for an entry that does not exist is 404, and a failed read is an error, not 'no reflection' (Rule 7)", async () => {
    await bootReflection();
    expect((await h.api("GET", "/api/workspace/journal/entries/00000000-0000-4000-8000-000000000000/reflection")).status).toBe(404);
    expect((await h.api("GET", "/api/workspace/journal/entries/not-a-uuid/reflection")).status).toBe(404);
    sb.fail.journal_reflections = { message: "connection reset" };
    const failed = await h.api("GET", `/api/workspace/journal/entries/${seeded.today}/reflection`);
    expect(failed.status).toBe(500);
    expect(failed.data.reflection).toBeUndefined();
    // The table not being there yet is "not available yet", before any model runs.
    sb.fail.journal_reflections = { message: "Could not find the table 'public.journal_reflections' in the schema cache", code: "PGRST205" };
    const missing = await h.api("GET", `/api/workspace/journal/entries/${seeded.today}/reflection`);
    expect(missing.status).toBe(503);
    expect(missing.data.error).toMatch(/isn't available yet/);
  });

  it("DELETE removes this entry's reflection only, leaves the entry as written, and says when there was none", async () => {
    await bootReflection();
    const entryBefore = JSON.stringify((await h.mem.getJournalEntries()).find((e: any) => e.id === seeded.today));
    const gone = await h.api("DELETE", `/api/workspace/journal/entries/${seeded.today}/reflection`);
    expect(gone.status, JSON.stringify(gone.data)).toBe(200);
    expect(gone.data).toEqual({ deleted: true });
    expect(sb.tables.journal_reflections.map((r) => r.id)).toEqual(["r-other"]);
    expect(JSON.stringify((await h.mem.getJournalEntries()).find((e: any) => e.id === seeded.today))).toBe(entryBefore);
    // Nothing left to remove; another account's row on the same entry id is never touched.
    expect((await h.api("DELETE", `/api/workspace/journal/entries/${seeded.today}/reflection`)).data).toEqual({ deleted: false });
    expect((await h.api("DELETE", `/api/workspace/journal/entries/${seeded.old}/reflection`)).data).toEqual({ deleted: false });
    expect(sb.tables.journal_reflections.map((r) => r.id)).toEqual(["r-other"]);
  });

  it("DELETE for an entry that does not exist is 404; a failed delete is an error, never 'deleted'", async () => {
    await bootReflection();
    expect((await h.api("DELETE", "/api/workspace/journal/entries/00000000-0000-4000-8000-000000000000/reflection")).status).toBe(404);
    sb.fail.journal_reflections = { message: "permission denied" };
    const r = await h.api("DELETE", `/api/workspace/journal/entries/${seeded.today}/reflection`);
    expect(r.status).toBe(500);
    expect(r.data.deleted).toBeUndefined();
    expect(sb.tables.journal_reflections.map((x) => x.id)).toEqual(["r-1", "r-other"]);
  });
});

describe("GET /api/workspace/modes/:id/digest", () => {
  it("reads the mode's kept check-in answers; a mode with none has no runs; reading writes nothing", async () => {
    await boot();
    const at = "2026-11-29T15:00:00.000Z";
    await h.mem.setPreference(modeDigestKey("m-1"), JSON.stringify({ runs: {
      "tab-a": { at, question: "How is my week going?", read: ["health"], items: [
        { kind: "win", title: "Three workouts", detail: "You trained on three days.", sources: ["health"] },
        // A finding that names a source the run was never sent is not kept (AM5).
        { kind: "watch", title: "Spending is up", detail: "You spent more this week.", sources: ["finance"] },
      ] },
      "tab-bad": { at: "not-a-date", items: [] },
    } }));
    prefWrites.length = 0;
    const r = await h.api("GET", "/api/workspace/modes/m-1/digest");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(Object.keys(r.data.runs)).toEqual(["tab-a"]);
    expect(r.data.runs["tab-a"].at).toBe(at);
    expect(r.data.runs["tab-a"].items).toHaveLength(1);
    expect(r.data.runs["tab-a"].items[0]).toMatchObject({ title: "Three workouts", kind: "win", sources: ["health"] });
    expect((await h.api("GET", "/api/workspace/modes/m-other/digest")).data).toEqual({ runs: {} });
    expect(prefWrites).toEqual([]);
    expect(model.calls).toEqual([]);
  });

  it("a failed read is an error, not 'no check-ins' (Rule 7)", async () => {
    await boot();
    h.mem.getPreference = async () => { throw new Error("preferences unreachable"); };
    const r = await h.api("GET", "/api/workspace/modes/m-1/digest");
    expect(r.status).toBe(500);
    expect(r.data.runs).toBeUndefined();
  });
});
