// How an AI Mode looks (owner, 2026-11-29: "more pop out and more visually
// appealing and more customization … 'Make the background more futuristic'").
//
// What is pinned:
//  - A look is a description from fixed sets (AM1): a scene, a second color,
//    movement, glow. Anything else — a URL, markup, an unknown scene — is
//    dropped and the default for the mode's color stands in.
//  - A mode stored before looks existed reads with a default look.
//  - Plain words change the look by fixed rules, so the reviser answers with
//    no model; words about TONE stay a matter of personality.
//  - A change of look is listed for review before it is applied.
//  - A shared template carries the look; every built-in template has one.
import { describe, it, expect } from "vitest";
import {
  MAX_PINNED_MODES, TEMPLATE_GREETINGS, isModeChangeRequest, modeGreeting,
  MODE_COLOR_NAMES, MODE_ICONS, MODE_SCENES, MODE_TEMPLATES, TEMPLATE_THEMES, applyModePatch, defaultModeTheme, describeModeChanges, exportModeTemplate,
  importModeTemplate, inferModeFromText, lookFromWords, modeFromTemplate, parseAiModes, reviseModeByRules, sanitizeAiMode, sanitizeModeTheme, serializeAiModes,
} from "../shared/ai-modes";

const now = new Date("2026-11-29T12:00:00Z");
const coach = () => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], now);

describe("a look is a description from fixed sets", () => {
  it("keeps the parts it knows and drops the rest", () => {
    expect(sanitizeModeTheme({ scene: "grid", accent2: "cyan", motion: "lively", glow: false }, "violet")).toEqual({ scene: "grid", accent2: "cyan", motion: "lively", glow: false });
    const dirty = sanitizeModeTheme({ scene: "https://example.com/bg.png", accent2: "#ff0000", motion: "spin", glow: "yes", url: "x", html: "<img>" }, "green");
    expect(dirty).toEqual(defaultModeTheme("green"));
    expect(Object.keys(dirty).sort()).toEqual(["accent2", "glow", "motion", "scene"]);
  });

  it("a mode stored before looks existed reads with the default look for its color", () => {
    const { theme: _t, ...old } = coach();
    const [read] = parseAiModes(serializeAiModes([old as any]));
    expect(read.theme).toEqual(defaultModeTheme(read.color));
  });

  it("a PATCH may change the look, and only to something valid", () => {
    const m = coach();
    expect(applyModePatch(m, { theme: { ...m.theme, scene: "ember" } }, now)!.theme.scene).toBe("ember");
    expect(applyModePatch(m, { theme: { scene: "<script>" } }, now)!.theme).toEqual(defaultModeTheme(m.color));
  });

  it("the sets are the size the design promises, with no repeats", () => {
    expect(MODE_SCENES.length).toBe(12);
    expect(new Set(MODE_ICONS).size).toBe(MODE_ICONS.length);
    expect(MODE_ICONS.length).toBeGreaterThanOrEqual(60);
    expect(MODE_COLOR_NAMES.length).toBeGreaterThanOrEqual(16);
  });
});

describe("every built-in template has its own look, and sharing carries it", () => {
  it("each template names a valid scene", () => {
    for (const t of MODE_TEMPLATES) {
      expect(TEMPLATE_THEMES[t.key], t.key).toBeTruthy();
      expect(MODE_SCENES).toContain(modeFromTemplate(t, [], now).theme.scene);
    }
    expect(new Set(MODE_TEMPLATES.map((t) => modeFromTemplate(t, [], now).theme.scene)).size).toBeGreaterThanOrEqual(6);
  });

  it("an exported template keeps the look; importing it back gives the same look", () => {
    const m = applyModePatch(coach(), { color: "cyan", theme: { scene: "grid", accent2: "violet", motion: "lively", glow: true } }, now)!;
    const back = importModeTemplate(JSON.stringify(exportModeTemplate(m)), [], now)!;
    expect(back.theme).toEqual(m.theme);
    expect(back.color).toBe("cyan");
  });
});

describe("changing the look by talking, with no model", () => {
  it("'Make the background more futuristic' → the neon grid, and it is listed for review", () => {
    const before = coach();
    const after = reviseModeByRules(before, "Make the background more futuristic", now)!;
    expect(after.theme.scene).toBe("grid");
    expect(after.color).toBe("cyan");
    expect(after.instructions).toBe(before.instructions);
    expect(after.tabs).toEqual(before.tabs);
    const changes = describeModeChanges(before, after);
    expect(changes.some((c) => /^Background: .* → Neon grid$/.test(c))).toBe(true);
  });

  it("a named color, less movement, no glow", () => {
    const m = coach();
    expect(reviseModeByRules(m, "change the color to green", now)!.color).toBe("green");
    expect(reviseModeByRules(m, "turn off the animation", now)!.theme.motion).toBe("still");
    expect(reviseModeByRules(m, "remove the glow", now)!.theme.glow).toBe(false);
    // The scene stays when only the color was asked for.
    expect(reviseModeByRules(m, "change the color to green", now)!.theme.scene).toBe(m.theme.scene);
  });

  it("words about tone stay a matter of personality, never the look", () => {
    const before = coach();
    const after = reviseModeByRules(before, "Make this coach more strict and direct", now)!;
    expect(after.theme).toEqual(before.theme);
    expect(after.color).toBe(before.color);
    expect(after.personality).toContain("more strict and direct");
  });

  it("words about the look that name nothing known are refused, not guessed", () => {
    expect(reviseModeByRules(coach(), "make the background look like my dog", now)).toBeNull();
    expect(lookFromWords("help me save money")).toEqual({});
  });

  it("a described mode with no template takes its look from the description", () => {
    const p = inferModeFromText("An AI with a futuristic neon look that quizzes me on trivia", [], now);
    expect(p.mode.theme.scene).toBe("grid");
    expect(sanitizeAiMode(p.mode, { keepJournal: false })!.theme).toEqual(p.mode.theme);
  });
});

describe("its own greeting (owner, 2026-11-29: a personalized greeting, chat first)", () => {
  it("every built-in template opens with one question of its own; a patch may change it", () => {
    for (const t of MODE_TEMPLATES) {
      const m = modeFromTemplate(t, [], now);
      expect(m.greeting, t.key).toBe(TEMPLATE_GREETINGS[t.key]);
      expect(m.greeting.endsWith("?"), t.key).toBe(true);
    }
    expect(applyModePatch(coach(), { greeting: "  Ready when you are.  " }, now)!.greeting).toBe("Ready when you are.");
    expect(applyModePatch(coach(), { greeting: "x".repeat(900) }, now)!.greeting.length).toBe(240);
  });

  it("a mode with no greeting opens with its name and line; someone returning is welcomed back by first name", () => {
    const bare = { name: "Mechanic", tagline: "Knows my cars.", greeting: "" };
    expect(modeGreeting(bare)).toBe("I'm Mechanic. Knows my cars. What would you like to talk about?");
    expect(modeGreeting(bare, { name: "Sam Lee" })).toBe("Hi Sam. I'm Mechanic. Knows my cars. What would you like to talk about?");
    const m = coach();
    expect(modeGreeting(m, { name: "Sam Lee", since: null })).toBe(m.greeting);
    expect(modeGreeting(m, { name: "Sam Lee", since: "3 days ago" })).toBe(`Good to see you again, Sam. ${m.greeting}`);
  });

  it("a greeting change is listed for review", () => {
    const before = coach();
    const after = applyModePatch(before, { greeting: "What are we working on?" }, now)!;
    expect(describeModeChanges(before, after)).toContain("Greeting: What are we working on?");
  });
});

describe("a wish about the mode itself, said in its conversation", () => {
  it("is recognised when it addresses the mode", () => {
    for (const said of [
      "Be more direct with me", "Please be less formal", "Change your appearance", "Focus more on my financial progress",
      "From now on, be more strict", "Make your background more futuristic", "Stop sugarcoating things", "Call yourself Max",
      "I want you to be more blunt", "Can you talk less like a textbook",
    ]) expect(isModeChangeRequest(said), said).toBe(true);
  });

  it("ordinary conversation, a question, and a request to remember are not", () => {
    for (const said of [
      "I want to focus more on my health", "I've been having trouble staying consistent lately", "Should I be more direct with my boss?",
      "Remember my long-term ambitions", "Please remember that I work nights", "What does my week look like?", "I changed my appearance last year",
      "My manager told me to be more assertive in meetings and I don't know how",
    ]) expect(isModeChangeRequest(said), said).toBe(false);
  });

  it("the fixed rules turn each wish into a change to the saved setup", () => {
    const m = coach();
    const direct = reviseModeByRules(m, "Be more direct with me", now)!;
    expect(direct.personality.startsWith("Be more direct")).toBe(true);
    expect(direct.personality).toContain("Warm");
    const focus = reviseModeByRules(m, "Focus more on my financial progress", now)!;
    expect(focus.instructions).toContain("Focus more on my financial progress.");
    expect(focus.instructions.startsWith(m.instructions)).toBe(true);
    expect(reviseModeByRules(focus, "Focus more on my financial progress", now)).toBeNull();
    const look = reviseModeByRules(m, "Change your appearance", now)!;
    expect(look.theme.scene).not.toBe(m.theme.scene);
    expect(look.theme.scene).not.toBe("plain");
    expect(look.color).not.toBe(m.color);
    expect(look.instructions).toBe(m.instructions);
    expect(reviseModeByRules(m, "Call yourself Max", now)!.name).toBe("Max");
  });

  it("the newest wish about tone leads, so it is never the part that gets cut off", () => {
    let m = coach();
    for (const wish of ["be more direct", "be less formal", "be more playful", "be more demanding", "be less wordy", "be more curious", "be more blunt"]) m = reviseModeByRules(m, wish, now)!;
    expect(m.personality.startsWith("be more blunt")).toBe(true);
    expect(m.personality.length).toBeLessThanOrEqual(200);
  });

  it("five modes sit in the main row", () => { expect(MAX_PINNED_MODES).toBe(5); });
});
