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
