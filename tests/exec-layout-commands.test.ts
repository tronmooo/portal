// Owner, 2026-12-01: "you should be able to say large medium small and you
// should be able to move it around." Layout said in words to the Executive AI
// Builder is read by fixed rules into actions on the draft.
import { describe, it, expect } from "vitest";
import { applyLayoutActions, builtinCardsMentioned, findCard, parseLayoutCommands, shownExecCards, sizeWordIn } from "../shared/exec-layout-commands";
import { DEFAULT_EXEC_CARD_PREFS, execCardSize, isExecCardVisible, lonelyMediumCards, parseExecCardPrefs, type ExecCardPrefs } from "../shared/exec-card-prefs";
import { cleanLayout } from "../shared/dashboard-engine";

const prefs = (over: Partial<ExecCardPrefs> = {}): ExecCardPrefs => ({
  ...DEFAULT_EXEC_CARD_PREFS, quiet: false, hidden: [], order: [], sizes: {},
  widgets: [{ id: "cb", title: "Calories Burned", icon: "flame", source: "trackers", metric: "caloriesBurned", limit: 4 }],
  ...over,
});

describe("cards are found by what they are called", () => {
  it("built-in names, custom titles, and nothing guessed", () => {
    const p = prefs();
    expect(findCard("the Money card", p)).toBe("money");
    expect(findCard("net worth", p)).toBe("money");
    expect(findCard("my to-do list", p)).toBe("tasks");
    expect(findCard("calories burned", p)).toBe("w:cb");
    expect(findCard("calories", p)).toBe("w:cb");
    expect(findCard("spending on groceries", p)).toBeNull();
  });
});

describe("a sentence about the layout becomes actions; the rest builds cards", () => {
  it("size, move, hide and show, several in one sentence", () => {
    const { actions, rest } = parseLayoutCommands("Make Money large and move Tasks to the top, then hide habits. Make the calories burned card small", prefs());
    expect(actions).toEqual([
      { kind: "size", card: "money", size: "large" },
      { kind: "move", card: "tasks", to: "top" },
      { kind: "hide", card: "habits" },
      { kind: "size", card: "w:cb", size: "small" },
    ]);
    expect(rest).toBe("");
  });

  it("a request for a NEW card is left for the builder, with its size word", () => {
    const { actions, rest } = parseLayoutCommands("show my spending on groceries", prefs());
    expect(actions).toEqual([]);
    expect(rest).toBe("show my spending on groceries");
    expect(sizeWordIn("a large card of my pets")).toBe("large");
    expect(sizeWordIn("Everything due this week, large")).toBeNull(); // the builder reads the trailing word itself
    expect(sizeWordIn("my dog's vet visits as a small card")).toBe("small");
    expect(sizeWordIn("my grocery spending")).toBeNull();
  });

  it("mixes: an arrangement and a new card in one sentence", () => {
    const { actions, rest } = parseLayoutCommands("move money up and a small card of my grocery spending", prefs());
    expect(actions).toEqual([{ kind: "move", card: "money", to: -1 }]);
    expect(rest).toBe("a small card of my grocery spending");
  });

  it("applies them to the layout and says what it did", () => {
    const p = prefs();
    const { actions } = parseLayoutCommands("make money small and move calories burned to the top and hide documents", p);
    const { prefs: next, done } = applyLayoutActions(p, actions);
    expect(execCardSize(next, "money")).toBe("small");
    expect(shownExecCards(next)[0]).toBe("w:cb");
    expect(isExecCardVisible(next, "documents")).toBe(false);
    expect(done).toEqual(["Money is now small", "Calories Burned moved to the top", expect.stringMatching(/^Documents is hidden/)]);
  });

  it("moving a hidden card shows it; up and down step over hidden cards", () => {
    const p = prefs({ hidden: ["habits"] });
    const shown = shownExecCards(p);
    const at = shown.indexOf("documents");
    const { prefs: up } = applyLayoutActions(p, [{ kind: "move", card: "documents", to: -1 }]);
    expect(shownExecCards(up).indexOf("documents")).toBe(at - 1);
    const { prefs: back } = applyLayoutActions(p, [{ kind: "move", card: "habits", to: "top" }]);
    expect(shownExecCards(back)[0]).toBe("habits");
  });
});

describe("small is a real size, stored and paired like medium", () => {
  it("survives a save and a read", () => {
    const stored = JSON.stringify({ ...prefs(), sizes: { money: "small", "w:cb": "small", tasks: "huge" } });
    const back = parseExecCardPrefs(stored);
    expect(back.sizes).toEqual({ money: "small", "w:cb": "small" });
    expect(cleanLayout({ sizes: { a: "small", b: "large", c: "x" } }, new Set(["a", "b", "c"])).sizes).toEqual({ a: "small", b: "large" });
  });
  it("two small cards share a phone row", () => {
    expect([...lonelyMediumCards([{ id: "a", size: "small" }, { id: "b", size: "small" }, { id: "c", size: "large" }])]).toEqual([]);
  });
});

describe("requests about built-in figures go to the built-in card", () => {
  it("net worth is the Money card; expirations are Needs Attention", () => {
    expect(builtinCardsMentioned("show my spending and net worth together")).toEqual(["money"]);
    expect(builtinCardsMentioned("documents expiring soon")).toEqual(["attention"]);
    expect(builtinCardsMentioned("my grocery spending")).toEqual([]);
  });
});
