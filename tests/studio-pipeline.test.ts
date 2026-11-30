// Tutorial Studio (studio/): the pure parts of the pipeline — the plan
// validator, the edit decision list, captions, chunking and control
// matching — plus the contract between the worker and the artifact page.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { normalizePlan, cleanRoute, actionLabel, PlanError } from "../studio/lib/plan";
import { PLAN_SCHEMA_PROMPT } from "../studio/lib/plan-schema";
import { buildEdl, windowEnd, EDL } from "../studio/lib/timeline";
import { cuesFromWords, captionsFromScript, toVtt, toSrt, CUE } from "../studio/lib/captions";
import { splitChunks } from "../studio/lib/chunks";
import { bestInventoryMatch, similarity, MIN_MATCH } from "../studio/lib/ground";

describe("plan validation", () => {
  it("keeps runnable steps and drops everything else", () => {
    const p = normalizePlan({
      title: "Add a task", startRoute: "/tasks",
      steps: [
        { action: "click", narration: "Press New Task.", target: { testId: "button-new-task", role: "button", name: "New Task" } },
        { action: "fill", narration: "Type a title.", target: { placeholder: "Task title" }, value: "Pick up dry cleaning" },
        { action: "eval", narration: "run code", value: "alert(1)" },
        { action: "click", narration: "no target" },
        { action: "goto", narration: "off site", route: "https://evil.example/" },
        { action: "press", narration: "bad key", key: "F12" },
        { action: "press", narration: "Submit.", key: "Enter" },
      ],
      verify: { route: "/tasks", expectText: ["Pick up dry cleaning", 42, ""] },
    });
    expect(p.steps.map((s) => s.action)).toEqual(["click", "fill", "press"]);
    expect(p.verify).toEqual({ route: "/tasks", expectText: ["Pick up dry cleaning"], narration: undefined });
    expect(p.surface).toBe("desktop");
    expect(p.intro).toContain("Add a task");
  });

  it("refuses a plan with nothing runnable", () => {
    expect(() => normalizePlan({ steps: [{ action: "eval" }] })).toThrow(PlanError);
    expect(() => normalizePlan(null)).toThrow(PlanError);
  });

  it("accepts only in-app routes", () => {
    expect(cleanRoute("/tasks")).toBe("/tasks");
    expect(cleanRoute("#/calendar")).toBe("/calendar");
    expect(cleanRoute("/workspace/notes?note=1")).toBe("/workspace/notes?note=1");
    for (const bad of ["https://x.y/", "//x.y", "/../etc", "javascript:alert(1)", "tasks", "/a b"]) expect(cleanRoute(bad)).toBeUndefined();
  });

  it("caps sizes and folds control characters", () => {
    const p = normalizePlan({ title: "x".repeat(500), steps: [{ action: "hover", narration: "a\u0000b\n\nc", target: { name: "Menu" } }] });
    expect(p.title.length).toBe(90);
    expect(p.steps[0].narration).toBe("ab c");
    expect(actionLabel(p.steps[0])).toBe("Point at “Menu”");
  });
});

describe("edit decision list", () => {
  const w = (index: number, start: number, end: number, narrationMs = 1000) => ({ index, start, end, narrationMs, title: `s${index}` });

  it("cuts the time between steps and crossfades at each cut", () => {
    const edl = buildEdl([w(0, 1000, 4000), w(1, 9000, 12000), w(2, 12050, 14000)], 2000, 2500);
    const [intro, a, b, c, outro] = edl.items;
    expect(intro).toMatchObject({ kind: "card", card: "intro", outStart: 0 });
    expect(a).toMatchObject({ kind: "clip", srcStart: 1000, srcEnd: 4000, fadeIn: EDL.fadeMs });
    expect(a.outStart).toBe(intro.duration - EDL.fadeMs);
    // 5 s of dead time between step 0 and 1 is gone: the clip follows at once.
    expect(b.outStart).toBe(a.outStart + a.duration - EDL.fadeMs);
    // Step 2 began 50 ms after step 1 ended: one shot, no transition.
    expect(c).toMatchObject({ fadeIn: 0, outStart: b.outStart + b.duration });
    expect(outro).toMatchObject({ kind: "card", card: "outro", fadeIn: EDL.fadeMs });
    expect(edl.totalMs).toBe(outro.outStart + outro.duration);
    expect(edl.chapters.map((x) => x.title)).toEqual(["Introduction", "s0", "s1", "s2", "Summary"]);
  });

  it("starts each step's narration with its own clip", () => {
    const edl = buildEdl([w(0, 0, 5000, 3000), w(1, 8000, 9000, 0)], 0, 0);
    const clip0 = edl.items[1] as any, clip1 = edl.items[2] as any;
    expect(clip0.audioAt).toBe(clip0.outStart + clip0.fadeIn + EDL.narrationLeadMs);
    expect(clip1.audioAt).toBeNull();
    expect(edl.items[0]).toMatchObject({ audioAt: null, duration: EDL.introMinMs });
  });

  it("keeps a window open until its narration is spoken", () => {
    expect(windowEnd(1000, 1500, 4000)).toBe(1000 + EDL.narrationLeadMs + 4000 + 350);
    expect(windowEnd(1000, 9000, 1000)).toBe(9000);
  });

  it("rejects overlapping or empty captures", () => {
    expect(() => buildEdl([w(0, 0, 3000), w(1, 2000, 4000)], 0, 0)).toThrow(/overlap/);
    expect(() => buildEdl([], 0, 0)).toThrow(/nothing/);
  });
});

describe("captions", () => {
  it("breaks at sentence ends, pauses and line length", () => {
    const words = "Press New Task. Then type a clear title for the task you want to remember tomorrow".split(" ")
      .map((word, i) => ({ word, start: i * 300 + (i >= 3 ? 900 : 0), end: i * 300 + 250 + (i >= 3 ? 900 : 0) }));
    const cues = cuesFromWords(words);
    expect(cues[0].text).toBe("Press New Task.");
    for (const c of cues) expect(c.text.length).toBeLessThanOrEqual(CUE.maxChars);
    for (let i = 1; i < cues.length; i++) expect(cues[i].start).toBeGreaterThanOrEqual(cues[i - 1].end);
  });

  it("falls back to the script spread over each clip", () => {
    const cues = captionsFromScript([{ text: "Hello there.", start: 1000, duration: 2000 }, { text: "", start: 4000, duration: 500 }]);
    expect(cues).toHaveLength(1);
    expect(cues[0]).toMatchObject({ text: "Hello there.", start: 1000 });
    expect(cues[0].end).toBeCloseTo(3000, 0);
  });

  it("writes WebVTT and SRT without markup", () => {
    const cues = [{ start: 61_250, end: 63_000, text: "<b>Saved</b> --> done" }];
    expect(toVtt(cues)).toBe("WEBVTT\n\n00:01:01.250 --> 00:01:03.000\nbSaved/b → done\n");
    expect(toSrt(cues)).toBe("1\n00:01:01,250 --> 00:01:03,000\nbSaved/b → done\n");
  });
});

describe("chunks and control matching", () => {
  it("splits base64 on 4-character boundaries and joins back", () => {
    const b64 = Buffer.from("x".repeat(10_000)).toString("base64");
    const parts = splitChunks(b64, 1024);
    expect(parts.join("")).toBe(b64);
    expect(parts.slice(0, -1).every((p) => p.length === 1024)).toBe(true);
    expect(() => splitChunks(b64, 1023)).toThrow();
  });

  it("matches a renamed control and refuses a weak one", () => {
    const items = [
      { idx: 0, role: "button", name: "New Task", testId: "button-new-task" },
      { idx: 1, role: "button", name: "Create", testId: "button-submit-task" },
      { idx: 2, role: "textbox", name: "", placeholder: "Task title", testId: "input-task-title" },
    ];
    expect(bestInventoryMatch({ role: "button", name: "Add task" }, items)).toBeNull();
    expect(bestInventoryMatch({ name: "+ New task" }, items)?.item.idx).toBe(0);
    expect(bestInventoryMatch({ placeholder: "title" }, items)?.item.idx).toBe(2);
    expect(bestInventoryMatch({ testId: "button-submit-task" }, items)?.item.idx).toBe(1);
    expect(similarity("Delete everything", "Create")).toBeLessThan(MIN_MATCH);
  });
});

describe("worker and artifact agree", () => {
  const page = readFileSync("studio/artifact/index.html", "utf8");
  it("the artifact plans with the same instructions as the worker", () => {
    expect(page).toContain(PLAN_SCHEMA_PROMPT);
  });
  it("the artifact interpolates only checked job ids into SQL and quotes text with dollar tags", () => {
    expect(page).toMatch(/UUID\.test\(activeId\)/);
    expect(page).toMatch(/UUID\.test\(id\)/);
    expect(page).toMatch(/studio_enqueue\(\$\{dq\(request\)\}/);
  });
  it("the queue functions match the migration", () => {
    const sql = readFileSync("migrations/20261130_tutorial_studio.sql", "utf8");
    expect(sql).toMatch(/revoke all on function public\.studio_enqueue\(text, jsonb, jsonb\) from public, anon, authenticated/);
    expect(sql).toMatch(/grant execute on function public\.studio_claim_job\(text\) to authenticated/);
    expect(sql).toMatch(/for update skip locked/);
  });
});
